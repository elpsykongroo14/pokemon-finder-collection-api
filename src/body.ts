//reading a JSON request body safely.
//
//'await request.json()' is the one-line version, and it is wrong for a
//public API: it reads the WHOLE body into memory before parsing, whatever
//its size. Cloudflare accepts request bodies up to 100 MB on a free plan
//domain, while a worker isolate has 128 MB of memory and 10 ms of CPU per
//request. so the body is read here as stream, and reading stops as soon as
//it passes a small limit: an oversized body costs us almost nothing.
//
//the steps each with its own refusal:
//1) the media type must be application/json   -> 415
//2) a declared Content-Length above the limit  -> 413, without reading
//3) the bytes actually received above the limit -> 413, reading stops there
//4) the bytes must be valid UTF-8               -> 400 invalid_json
//5) the text must be valid JSON                 -> 400 invalid_json
//what the JSON contains is not checked here: that is src/validate.ts.

import type { ErrorCode } from "./contract";

//the largest valid body (PUT /v1/collection/cards/{cardId}) is about 600
//bytes: a 100 character set name is at most 400 bytes of UTF-8, the rest are
//short fields. 2 KB is three times that, and still tiny
export const MAX_BODY_BYTES = 2048;

export type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413 | 415; code: ErrorCode; message: string };

const TOO_LARGE: BodyResult = {
  ok: false,
  status: 413,
  code: "payload_too_large",
  message: `the body must be at most ${MAX_BODY_BYTES} bytes`,
};

function invalidJson(message: string): BodyResult {
  return { ok: false, status: 400, code: "invalid_json", message };
}

export async function readJsonBody(
  request: Request,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<BodyResult> {
  //1) "application/json; charset=utf-8" -> "application/json". media types
  //are case-insensitive. JSON is always UTF-8 (RFC 8259), so the charset
  //parameter is ignored rather than trusted.
  const mediaType = (request.headers.get("Content-Type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  if (mediaType !== "application/json") {
    return {
      ok: false,
      status: 415,
      code: "unsupported_media_type",
      message: "send the body as Content-Type: application/json",
    };
  }

  //2) a client that announces a large body is refused before one byte is
  //read. the header is only a claim: a missing or false one is caught by counting the bytes that really arrive (step 3)
  const declared = request.headers.get("Content-Length");
  if (
    declared !== null &&
    /^\d+$/.test(declared) &&
    Number(declared) > maxBytes
  ) {
    return TOO_LARGE;
  }

  //3) read chunk by chunk, counting a request without a body has body null
  if (request.body === null) return invalidJson("the body is empty");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      //tell the stream we will no read any more, so the runtime can stop
      //receiving it instead of buffering the rest
      await reader.cancel();
      return TOO_LARGE;
    }
    chunks.push(value);
  }

  //join the chunks into one array of bytes
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  //4) fatal: true makes invalid UTF-8 an error. without it the decoder
  //silently replaces bad bytes with U+FFFD, and we would store text the
  //client never sent. ignoreBOM: false is the default behaviour (a leading
  //byte order mark is dropped); the workers types require both options.
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes,
    );
  } catch {
    return invalidJson("the body is not valid UTF-8");
  }

  //5) the size limit above also bounds how deep JSON can nest, so parsing
  //2 KB cannot exhaust the stack
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return invalidJson("the body is not valid JSON");
  }
}
