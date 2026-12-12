// @ts-check
import { Api } from 'teleproto';
import { decimal, tlType } from '../../../../telegram/tl-values.js';

/** @param {Api.MessageMediaPhoto} media */
function capturePhoto(media) {
  const sizes = (media.photo && 'sizes' in media.photo ? media.photo.sizes : [])
    .filter(size => 'w' in size && 'h' in size)
    .filter(size => Number.isFinite(size.w) && Number.isFinite(size.h))
    .map(size => ({ width: size.w, height: size.h, size: 'size' in size ? size.size ?? null : null }));
  return {
    type: /** @type {const} */ ('photo'),
    id: decimal(media.photo?.id),
    spoiler: Boolean(media.spoiler),
    ttlSeconds: media.ttlSeconds ?? null,
    sizes,
  };
}

/** @param {Api.TypeDocumentAttribute[]} attributes */
function documentAttributes(attributes) {
  /** @type {{ video?: Api.DocumentAttributeVideo, audio?: Api.DocumentAttributeAudio,
   * image?: Api.DocumentAttributeImageSize, fileName?: string, sticker: boolean, animated: boolean }} */
  const fields = { sticker: false, animated: false };
  for (const attribute of attributes) {
    if (attribute instanceof Api.DocumentAttributeVideo) fields.video ??= attribute;
    else if (attribute instanceof Api.DocumentAttributeAudio) fields.audio ??= attribute;
    else if (attribute instanceof Api.DocumentAttributeImageSize) fields.image ??= attribute;
    else if (attribute instanceof Api.DocumentAttributeFilename) fields.fileName ??= attribute.fileName;
    else if (attribute instanceof Api.DocumentAttributeSticker) fields.sticker = true;
    else if (attribute instanceof Api.DocumentAttributeAnimated) fields.animated = true;
  }
  return fields;
}

/** @param {Api.MessageMediaDocument} media */
function captureDocument(media) {
  const { document } = media;
  const attributes = document && 'attributes' in document ? document.attributes ?? [] : [];
  const { video, audio, image, fileName, sticker, animated } = documentAttributes(attributes);
  const dimensions = video ?? image;
  return {
    type: /** @type {const} */ ('document'),
    id: decimal(document?.id),
    mimeType: document && 'mimeType' in document ? document.mimeType ?? null : null,
    size: document && 'size' in document ? decimal(document.size) : null,
    fileName: fileName ?? null,
    width: dimensions?.w ?? null,
    height: dimensions?.h ?? null,
    duration: video?.duration ?? audio?.duration ?? null,
    spoiler: Boolean(media.spoiler),
    ttlSeconds: media.ttlSeconds ?? null,
    video: Boolean(media.video || video),
    voice: Boolean(media.voice || audio?.voice),
    round: Boolean(media.round || video?.roundMessage),
    sticker,
    animated,
  };
}

/** @param {Api.MessageMediaWebPage} media */
function captureWebPage({ webpage }) {
  return {
    type: /** @type {const} */ ('webPage'),
    url: webpage && 'url' in webpage ? webpage.url ?? null : null,
    title: webpage && 'title' in webpage ? webpage.title ?? null : null,
    description: webpage && 'description' in webpage ? webpage.description ?? null : null,
    siteName: webpage && 'siteName' in webpage ? webpage.siteName ?? null : null,
  };
}

/** @param {Api.MessageMediaPoll} media */
function capturePoll({ poll, results }) {
  return {
    type: /** @type {const} */ ('poll'),
    id: decimal(poll?.id),
    question: poll?.question?.text ?? null,
    answers: (poll?.answers ?? []).map(answer => answer.text?.text ?? null),
    totalVoters: results?.totalVoters ?? null,
    closed: Boolean(poll?.closed),
  };
}

/** @param {Api.TypeMessageMedia} [media] */
export function captureMedia(media) {
  if (!media || media instanceof Api.MessageMediaEmpty) return null;
  if (media instanceof Api.MessageMediaPhoto) return capturePhoto(media);
  if (media instanceof Api.MessageMediaDocument) return captureDocument(media);
  if (media instanceof Api.MessageMediaWebPage) return captureWebPage(media);
  if (media instanceof Api.MessageMediaPoll) return capturePoll(media);
  const type = tlType(media.className, 'MessageMedia');
  return type ? { type } : null;
}
