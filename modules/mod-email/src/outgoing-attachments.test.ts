import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { EmailService } from './index.ts';

const draftsIn = async (service: EmailService) => (await service.page({ folder: 'drafts', limit: 50 })).messages;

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

test('a draft that is changed while it is being sent stays, with its file', async () => {
  const db = new Database(':memory:');
  const mail = { subject: 'Plan', body: 'What goes out' };
  let whileSending: () => Promise<unknown> = async () => {};
  const service = new EmailService(db, undefined, async () => {
    await whileSending();
    return { messageId: '<1@example.test>' };
  });
  try {
    const bytes = Buffer.from('the plan');
    await service.addFilePiece({ fileId: 'att_plan0001', name: 'plan.txt', sizeBytes: bytes.length, offset: 0, bytes });
    const draft = await service.saveDraftAndSync({ ...mail, toAddr: 'bo@example.test', files: [{ id: 'att_plan0001', name: 'plan.txt' }] });
    const contentOf = async (id: string): Promise<string[]> => Promise.all(
      service.listEmailAttachments(id).map(async (file) => Buffer.from((await service.getAttachment(file.id)).contentBase64, 'base64').toString()),
    );
    whileSending = () => service.saveDraftAndSync({ ...mail, id: draft.id, toAddr: 'bo@example.test', body: 'What was written since' });

    const first = await service.send({ ...mail, to: 'bo@example.test', draftId: draft.id, draftSavedAt: draft.receivedAt });
    expect(first.draftStays).toBe(true);
    const [kept] = await draftsIn(service);
    expect(kept!.body).toBe('What was written since');
    expect([await contentOf(first.id), await contentOf(kept!.id)]).toEqual([['the plan'], ['the plan']]);

    whileSending = async () => {};
    await service.send({ ...mail, to: 'bo@example.test', draftId: kept!.id, draftSavedAt: kept!.receivedAt });
    expect(await draftsIn(service)).toEqual([]);
  } finally {
    service.dispose();
    db.close();
  }
});

test('a draft that is saved from an older version of it replaces nothing, and has its files also after that was sent', async () => {
  const db = new Database(':memory:');
  const service = new EmailService(db, undefined, async () => ({ messageId: '<1@example.test>' }));
  try {
    const bytes = Buffer.from('the plan');
    const file = { id: 'att_plan0001', name: 'plan.txt' };
    await service.addFilePiece({ fileId: file.id, name: file.name, sizeBytes: bytes.length, offset: 0, bytes });
    const mail = { toAddr: 'bo@example.test', subject: 'Plan' };
    const first = await service.saveDraftAndSync({ ...mail, body: 'First', files: [file] });
    const asOpened = { ...mail, id: first.id, draftSavedAt: first.receivedAt, draftFiles: [file] };
    const drafts = async (): Promise<string[]> => (await Promise.all((await draftsIn(service)).map(async ({ id, body }) => (
      `${body}: ${(await Promise.all(service.listEmailAttachments(id).map(async (a) => Buffer.from((await service.getAttachment(a.id)).contentBase64, 'base64').toString()))).join()}`
    )))).sort();

    await service.saveDraftAndSync({ ...asOpened, body: 'From one window' });
    expect((await service.saveDraftAndSync({ ...asOpened, body: 'From the other' })).draftStays).toBe(true);
    expect(await drafts()).toEqual(['From one window: the plan', 'From the other: the plan']);

    await service.send({ to: mail.toAddr, subject: mail.subject, body: 'From one window', draftId: first.id });
    await service.saveDraftAndSync({ ...asOpened, body: 'After it was sent' });
    expect(await drafts()).toEqual(['After it was sent: the plan', 'From the other: the plan']);
  } finally {
    service.dispose();
    db.close();
  }
});

test('what was typed into a draft and left there is kept once that draft was sent elsewhere, one time and with its file', async () => {
  const db = new Database(':memory:');
  const service = new EmailService(db, undefined, async () => ({ messageId: '<1@example.test>' }));
  try {
    const bytes = Buffer.from('the plan');
    const file = { id: 'att_plan0001', name: 'plan.txt' };
    await service.addFilePiece({ fileId: file.id, name: file.name, sizeBytes: bytes.length, offset: 0, bytes });
    const mail = { toAddr: 'bo@example.test', subject: 'Plan' };
    const first = await service.saveDraftAndSync({ ...mail, body: 'First', files: [file] });
    const typed = { ...mail, id: first.id, draftSavedAt: first.receivedAt, draftFiles: [file], body: 'Typed and left' };

    expect(await service.keepTyped(typed)).toEqual({});
    expect((await draftsIn(service)).map(({ body }) => body)).toEqual(['First']);

    await service.send({ to: mail.toAddr, subject: mail.subject, body: 'First', draftId: first.id });
    expect(await service.keepTyped({ ...typed, body: 'First' })).toEqual({ isSent: true });
    expect(await Promise.all([service.keepTyped(typed), service.keepTyped(typed)])).toEqual([{ isSaved: true }, { isSaved: true }]);
    expect(await service.keepTyped(typed)).toEqual({ isSaved: true });
    const kept = await draftsIn(service);
    expect(kept.map(({ body }) => body)).toEqual(['Typed and left']);
    const [copy] = service.listEmailAttachments(kept[0]!.id);
    expect(Buffer.from((await service.getAttachment(copy!.id)).contentBase64, 'base64').toString()).toBe('the plan');
  } finally {
    service.dispose();
    db.close();
  }
});
