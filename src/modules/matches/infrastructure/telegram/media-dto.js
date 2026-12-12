import { Api } from 'teleproto';
import { decimal, tlType } from '../../../../telegram/tl-values.js';

function capturePhoto(media) {
  const sizes = (media.photo?.sizes ?? [])
    .filter(size => Number.isFinite(size.w) && Number.isFinite(size.h))
    .map(size => ({ width: size.w, height: size.h, size: size.size ?? null }));
  return {
    type: 'photo',
    id: decimal(media.photo?.id),
    spoiler: Boolean(media.spoiler),
    ttlSeconds: media.ttlSeconds ?? null,
    sizes,
  };
}

function captureDocument(media) {
  const { document } = media;
  const attributes = document?.attributes ?? [];
  const video = attributes.find(attribute => attribute instanceof Api.DocumentAttributeVideo);
  const audio = attributes.find(attribute => attribute instanceof Api.DocumentAttributeAudio);
  const dimensions = video ?? attributes.find(attribute => attribute instanceof Api.DocumentAttributeImageSize);
  return {
    type: 'document',
    id: decimal(document?.id),
    mimeType: document?.mimeType ?? null,
    size: decimal(document?.size),
    fileName: attributes.find(attribute => attribute instanceof Api.DocumentAttributeFilename)?.fileName ?? null,
    width: dimensions?.w ?? null,
    height: dimensions?.h ?? null,
    duration: video?.duration ?? audio?.duration ?? null,
    spoiler: Boolean(media.spoiler),
    ttlSeconds: media.ttlSeconds ?? null,
    video: Boolean(media.video || video),
    voice: Boolean(media.voice || audio?.voice),
    round: Boolean(media.round || video?.roundMessage),
    sticker: attributes.some(attribute => attribute instanceof Api.DocumentAttributeSticker),
    animated: attributes.some(attribute => attribute instanceof Api.DocumentAttributeAnimated),
  };
}

export function captureMedia(media) {
  if (!media || media instanceof Api.MessageMediaEmpty) return null;
  if (media instanceof Api.MessageMediaPhoto) return capturePhoto(media);
  if (media instanceof Api.MessageMediaDocument) return captureDocument(media);
  if (media instanceof Api.MessageMediaWebPage) {
    const { webpage } = media;
    return {
      type: 'webPage',
      url: webpage?.url ?? null,
      title: webpage?.title ?? null,
      description: webpage?.description ?? null,
      siteName: webpage?.siteName ?? null,
    };
  }
  if (media instanceof Api.MessageMediaPoll) {
    const { poll, results } = media;
    return {
      type: 'poll',
      id: decimal(poll?.id),
      question: poll?.question?.text ?? null,
      answers: (poll?.answers ?? []).map(answer => answer.text?.text ?? null),
      totalVoters: results?.totalVoters ?? null,
      closed: Boolean(poll?.closed),
    };
  }
  const type = tlType(media.className, 'MessageMedia');
  return type ? { type } : null;
}
