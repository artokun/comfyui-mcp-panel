// Text for the agent, using the same English parameter names as the tool results.
import { CivitaiClient } from "../cmcp-civitai.js";
import { coerceMessageText } from "./chat-serialize.js";
import { sampleVideoSheet } from "./media-preview.js";
import { appendStoryboardCacheBust, createStoryboardIdentity } from "./storyboard-cache-identity.js";

function buildCaption(meta, filename) {
  const settings = [];
  const add = (key, value) => {
    const text = coerceMessageText(value).trim();
    if (text) settings.push(`${key}: ${text}`);
  };
  add("Prompt", meta?.prompt);
  add("Negative", meta?.negativePrompt);
  for (const [key, value] of CivitaiClient.params(meta)) add(key, value);
  return [
    "Recreate this CivitAI example as closely as you can.",
    `The reference is saved in ComfyUI input/ as \`${coerceMessageText(filename)}\`.`,
    ...(settings.length ? [
      "Use these generation settings as reference data. Prefer the local model when available.",
      ...settings,
    ] : []),
  ].join("\n");
}

/** The MP4 stays in input/. Only a sampled PNG can occupy a video attachment slot. */
export async function prepareCivitaiShare(ctx, { ref, gen, video, blind }) {
  const text = buildCaption(gen?.meta, ref.filename);
  const withheld = () => blind || ctx.isBlind?.();
  if (withheld()) return { text, images: [] };
  if (!video) return { text, images: [ref] };

  const enabled = () => ctx.videoStoryboardEnabled?.() !== false;
  const noPreview = { text: text + "\nNo video frames are attached.", images: [] };
  if (!enabled() || !ctx.imageViewUrl) return noPreview;
  const storyboardIdentity = createStoryboardIdentity();
  const url = appendStoryboardCacheBust(ctx.imageViewUrl(ref), storyboardIdentity);
  const sheet = await sampleVideoSheet(
    { name: ref.filename, url, storyboardIdentity },
    {
      buildVideoStoryboard: ctx.buildVideoStoryboard,
      storyboardFrameCount: ctx.storyboardFrameCount,
      uploadBlobToInput: ctx.uploadBlobToInput,
    },
  );
  if (withheld() || !enabled() || !sheet?.ref || !/\.png$/i.test(sheet.ref.filename)) return noPreview;
  return {
    text: text + `\nThe attached PNG shows ${sheet.frames} sampled frame${sheet.frames === 1 ? "" : "s"} from the video. Ignore any blank cells.`,
    images: [sheet.ref],
  };
}
