import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { EmailService } from './index.ts';

test('files added to a mail are still there after it could not be sent, stay with its draft, and are not taken from other mails', async () => {
  const db = new Database(':memory:');
  let isOnline = false;
  const out: string[][] = [];
  const service = new EmailService(db, undefined, async ({ attachments = [] }) => {
    if (!isOnline) throw new Error('No connection');
    out.push(attachments.map(({ filename, contentBase64 }) => `${filename}: ${Buffer.from(contentBase64, 'base64').toString()}`));
    return { messageId: `<${out.length}@example.test>` };
  });
  try {
    const add = async (id: string, name: string, text: string) => {
      const bytes = Buffer.from(text);
      const piece = { fileId: id, name, sizeBytes: bytes.length };
      await service.addFilePiece({ ...piece, offset: 0, bytes: bytes.subarray(0, 4) });
      expect(await service.addFilePiece({ ...piece, offset: 4, bytes: bytes.subarray(4) })).toEqual({ received: bytes.length, isWhole: true });
      return { id, name };
    };
    const filesOf = (id: string): string[] => service.listEmailAttachments(id).map(({ filename }) => filename);
    const mail = { to: 'bo@example.test', subject: 'Files', body: 'Here they are' };
    const report = await add('att_report01', 'report.txt', 'the report');
    const plan = await add('att_plan0001', 'plan.txt', 'the plan');

    await expect(service.send({ ...mail, files: [report, plan] })).rejects.toThrow('No connection');
    const draft = await service.saveDraftAndSync({ toAddr: mail.to, subject: mail.subject, body: mail.body, files: [report, plan] });
    expect(filesOf(draft.id)).toEqual(['report.txt', 'plan.txt']);
    // As an app does that knows nothing of its files
    await service.saveDraftAndSync({ id: draft.id, toAddr: mail.to, subject: mail.subject, body: 'Changed' });

    await expect(service.send({ ...mail, draftId: draft.id, takenOff: [plan.id] })).rejects.toThrow('No connection');
    expect(filesOf(draft.id)).toEqual(['report.txt', 'plan.txt']);
    isOnline = true;
    const notes = await add('att_notes001', 'notes.txt', 'the notes');
    const first = await service.send({ ...mail, draftId: draft.id, takenOff: [plan.id], files: [notes] });
    const second = await service.send({ ...mail, files: [{ id: service.listEmailAttachments(first.id)[0]!.id, name: 'report.txt' }] });

    expect(out).toEqual([['report.txt: the report', 'notes.txt: the notes'], ['report.txt: the report']]);
    expect(filesOf(first.id)).toEqual(['report.txt', 'notes.txt']);
    const [copy] = service.listEmailAttachments(second.id);
    expect(Buffer.from((await service.getAttachment(copy!.id)).contentBase64, 'base64').toString()).toBe('the report');
  } finally {
    service.dispose();
    db.close();
  }
});
