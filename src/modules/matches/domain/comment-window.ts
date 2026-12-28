// Telegram timestamps are Unix seconds. The end is exclusive, including on a
// retry or edit delivered after the original comment was published.
export class CommentWindow {
  static readonly days = 7;
  static readonly #day = 24 * 60 * 60;
  static readonly #seconds = CommentWindow.days * CommentWindow.#day;

  // Keep the persisted seek boundary stable during a UTC day. Individual
  // posts are still checked to the second when the page is processed.
  static historyFloor(now = Math.floor(Date.now() / 1000)) {
    return Math.floor(now / CommentWindow.#day) * CommentWindow.#day - CommentWindow.#seconds;
  }

  static firstSecond(now = Math.floor(Date.now() / 1000)) {
    return now - CommentWindow.#seconds + 1;
  }

  static validTimestamp(date: number | undefined): date is number {
    return date !== undefined && Number.isSafeInteger(date) && date > 0;
  }

  static open(published: number | undefined, now?: number) {
    return CommentWindow.validTimestamp(published) && published >= CommentWindow.firstSecond(now);
  }

  // Missing or malformed timestamps are insufficient evidence to retire a hold.
  static expired(published: number | undefined) {
    return CommentWindow.validTimestamp(published) && published < CommentWindow.firstSecond();
  }

  static accepts(published: number | undefined, sent: number) {
    return published !== undefined && CommentWindow.open(published) && CommentWindow.validTimestamp(sent) &&
      sent >= published && sent < published + CommentWindow.#seconds;
  }
}
