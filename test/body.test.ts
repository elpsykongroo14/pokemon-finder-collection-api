//unit tests for src/body.ts: reading a JSON body with a size limit.
//
//requests are built directly (no worker.fetch): the function only needs a
//Request. the streaming tests use a ReadableStream body, which has no
//Content-Length, to prove the limit holds even when nothing is declared.

import { describe, expect, it } from "vitest";
import { MAX_BODY_BYTES, readJsonBody } from "../src/body";

const JSON_TYPE = { "Content-Type": "application/json" };

function put(
  body: BodyInit | null,
  headers: Record<string, string> = JSON_TYPE,
) {
  return new Request("https://api.test/v1/collection/cards/base1-58", {
    method: "PUT",
    headers,
    body,
  });
}

//a body sent as a stream of chunks, with no Content-Length
function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe("readJsonBody", () => {
  it("parses a JSON object", async () => {
    expect(await readJsonBody(put('{"quantity":2}'))).toEqual({
      ok: true,
      value: { quantity: 2 },
    });
  });

  it("accepts the media type with a charset and in any case", async () => {
    const result = await readJsonBody(
      put("[]", { "Content-Type": "Application/JSON; charset=UTF-8" }),
    );
    expect(result).toEqual({ ok: true, value: [] });
  });

  it("returns any JSON value: deciding what is acceptable is validate.ts's job", async () => {
    expect(await readJsonBody(put("null"))).toEqual({ ok: true, value: null });
  });

  it("decodes UTF-8 text", async () => {
    expect(await readJsonBody(put('"Pokémon — ★"'))).toEqual({
      ok: true,
      value: "Pokémon — ★",
    });
  });

  it.each([
    ["no Content-Type", {}],
    [
      "text/plain (what a cross-site form can send)",
      { "Content-Type": "text/plain" },
    ],
    [
      "a form encoding",
      { "Content-Type": "application/x-www-form-urlencoded" },
    ],
    ["a look-alike type", { "Content-Type": "application/jsonp" }],
  ])("refuses %s with 415", async (_label, headers) => {
    expect(await readJsonBody(put('{"quantity":2}', headers))).toEqual({
      ok: false,
      status: 415,
      code: "unsupported_media_type",
      message: "send the body as Content-Type: application/json",
    });
  });

  it("accepts a body of exactly the limit", async () => {
    //a JSON string of MAX_BODY_BYTES bytes: two quotes plus the letters
    const text = `"${"a".repeat(MAX_BODY_BYTES - 2)}"`;
    const result = await readJsonBody(put(text));
    expect(result.ok).toBe(true);
  });

  it("refuses a body one byte over the limit with 413", async () => {
    const text = `"${"a".repeat(MAX_BODY_BYTES - 1)}"`;
    expect(await readJsonBody(put(text))).toEqual({
      ok: false,
      status: 413,
      code: "payload_too_large",
      message: `the body must be at most ${MAX_BODY_BYTES} bytes`,
    });
  });

  it("refuses a declared Content-Length over the limit without reading the body", async () => {
    const request = put('{"quantity":2}', {
      ...JSON_TYPE,
      "Content-Length": "5000000",
    });

    const result = await readJsonBody(request);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(413);
    //bodyUsed becomes true as soon as anything starts reading the body
    expect(request.bodyUsed).toBe(false);
  });

  it("counts the bytes of a streamed body that declares no length", async () => {
    const chunk = new Uint8Array(1000).fill(0x61); //"aaa..."
    const result = await readJsonBody(put(streamOf([chunk, chunk, chunk])));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(413);
  });

  it("stops reading an endless body as soon as it passes the limit", async () => {
    let chunksPulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new Uint8Array(512));
      },
    });

    const result = await readJsonBody(put(endless));

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(413);
    //2,048 bytes is 4 chunks; the 5th crosses the limit and reading stops.
    //a few more may be pulled ahead by the stream's own buffering, never all
    expect(chunksPulled).toBeLessThan(10);
  });

  it("refuses bytes that are not valid UTF-8", async () => {
    //0xff can never appear in UTF-8
    const bytes = new Uint8Array([0x22, 0xff, 0x22]); //'"', 0xff, '"'
    expect(await readJsonBody(put(streamOf([bytes])))).toEqual({
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "the body is not valid UTF-8",
    });
  });

  it.each([
    ["broken JSON", '{"quantity":'],
    ["single quotes", "{'quantity':2}"],
    ["a trailing comma", '{"quantity":2,}'],
    ["an empty string body", ""],
  ])("refuses %s with 400 invalid_json", async (_label, text) => {
    const result = await readJsonBody(put(text));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid_json");
  });

  it("refuses a request with no body at all", async () => {
    expect(await readJsonBody(put(null))).toEqual({
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "the body is empty",
    });
  });
});
