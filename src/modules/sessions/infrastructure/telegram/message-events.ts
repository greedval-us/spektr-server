import { Api } from 'teleproto';
import { EditedMessageEvent, NewMessage } from 'teleproto/events';

// One subscription and one identity gate for both new messages and edits.
export class MessageEvents extends NewMessage {
  override build(...args: Parameters<NewMessage['build']>) {
    const [update] = args;
    if (!(update instanceof Api.UpdateEditMessage || update instanceof Api.UpdateEditChannelMessage)) {
      return super.build(...args);
    }
    if (!(update.message instanceof Api.Message)) return;
    const event = new EditedMessageEvent(update.message, update);
    this.addAttributes(event);
    return event;
  }
}
