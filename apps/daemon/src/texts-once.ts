import { isMarkedText, markOfText, type EventEnvelope, type ReplyMarks, type SessionReply, type TextMark, type WsServerFrame } from '@goodvibes/contracts';

/** How much of the text the app has, when the text begins with what it has. */
const heldOf = (text: string, held: TextMark | undefined): number =>
  held && isMarkedText(text.slice(0, held.length), held) ? held.length : 0;

/** The reply without the beginnings of its texts that the app has already. */
export function withoutHeld(reply: SessionReply, held: ReplyMarks): SessionReply {
  const { message } = reply;
  const { content, thinking } = message;
  const goesOnAt = { content: heldOf(content, held.content), thinking: heldOf(thinking ?? '', held.thinking) };
  return {
    ...reply,
    goesOnAt,
    message: { ...message, content: content.slice(goesOnAt.content), ...(thinking ? { thinking: thinking.slice(goesOnAt.thinking) } : {}) },
  };
}

/**
 * For one connection of an app that keeps what comes piece by piece (`texts=once`): what ends a reply doesn't bring its
 * text once more, only what tells whether the app has all of it. It takes the events as they are for this app.
 */
export class TextsOnce {
  /** The replies of which pieces went out, until they end. */
  private readonly inPieces = new Set<string>();

  inPlaceOfFrame(frame: WsServerFrame): WsServerFrame {
    return frame.kind === 'event' ? { ...frame, envelope: this.inPlaceOf(frame.envelope) } : frame;
  }

  inPlaceOf(envelope: EventEnvelope): EventEnvelope {
    const { event } = envelope;
    switch (event.type) {
      case 'turn.delta':
      case 'turn.thinking_delta':
        this.inPieces.add(event.assistantMessageId);
        return envelope;
      case 'turn.completed':
        this.inPieces.delete(event.assistantMessageId);
        return { ...envelope, event: { ...event, content: '' }, textsLeftOut: { content: markOfText(event.content) } };
      case 'turn.cancelled':
        this.inPieces.delete(event.assistantMessageId);
        return { ...envelope, event: { ...event, partialContent: '' }, textsLeftOut: { content: markOfText(event.partialContent) } };
      case 'turn.failed':
        this.inPieces.delete(event.assistantMessageId);
        return envelope;
      case 'message.upserted': {
        const { message } = event;
        const { id, content, thinking, deliveryState } = message;
        // What follows goes on after the text it has now, so that comes along.
        if (deliveryState === 'streaming' || !this.inPieces.delete(id)) return envelope;
        return {
          ...envelope,
          event: { ...event, message: { ...message, content: '', ...(thinking ? { thinking: '' } : {}) } },
          textsLeftOut: { content: markOfText(content), ...(thinking ? { thinking: markOfText(thinking) } : {}) },
        };
      }
      default:
        return envelope;
    }
  }
}
