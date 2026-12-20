// Pure parts of tools/repo-images.ts: the bb it may talk to, the private-data
// guard, the demo recording and the demo gateway.

import { describe, expect, it } from "vitest";

import { checkBase, demoWav, findPrivate, privateValues, REFUSED_PORTS } from "../../tools/repo-images/checks.js";
import { DEMO_REPLIES, promptKind, startDemoGateway } from "../../tools/repo-images/demo-gateway.js";

describe("checkBase", () => {
  it("accepts a loopback throwaway bb", () => {
    expect(checkBase("http://127.0.0.1:39926")).toEqual({ origin: "http://127.0.0.1:39926", port: 39926 });
    expect(checkBase("http://localhost:39926/settings").origin).toBe("http://localhost:39926");
  });

  it.each([...REFUSED_PORTS])("refuses port %i of the bb you work in", (port) => {
    expect(() => checkBase(`http://127.0.0.1:${port}`)).toThrow(/belongs to the bb you work in/u);
    expect(() => checkBase(`http://localhost:${port}/`)).toThrow(/belongs to the bb you work in/u);
  });

  it("refuses a missing URL, another host, https and an implicit port", () => {
    expect(() => checkBase(undefined)).toThrow(/--base/u);
    expect(() => checkBase("not a url")).toThrow(/not a URL/u);
    expect(() => checkBase("http://gateway.example.com:39926")).toThrow(/loopback/u);
    expect(() => checkBase("https://127.0.0.1:39926")).toThrow(/http:\/\//u);
    expect(() => checkBase("http://127.0.0.1")).toThrow(/explicit port/u);
  });
});

describe("private values", () => {
  it("drops short and empty values and duplicates", () => {
    expect(privateValues(["bb", "", undefined, "  ", "workstation-7", "workstation-7", "/home/someone"])).toEqual(["workstation-7", "/home/someone"]);
  });

  it("finds them case-insensitively", () => {
    expect(findPrivate("On Workstation-7 in /HOME/someone/x", ["workstation-7", "/home/someone", "sk-demo-1234"])).toEqual(["workstation-7", "/home/someone"]);
    expect(findPrivate("https://gateway.example.com/v1 [set]", ["sk-demo-1234", "127.0.0.1:41234"])).toEqual([]);
  });
});

describe("demoWav", () => {
  it("is a 16 kHz mono 16-bit WAV of the given length with sound in it", () => {
    const wav = demoWav(1);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(32_000);
    expect(wav.length).toBe(44 + 32_000);
    let peak = 0;
    for (let offset = 44; offset < wav.length; offset += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)));
    expect(peak).toBeGreaterThan(10_000);
  });
});

describe("demo gateway", () => {
  it("tells bb's sample prompts apart", () => {
    expect(promptKind("You create concise titles for coding tasks.")).toBe("title");
    expect(promptKind("Write a concise git commit message for the working tree.")).toBe("commit");
    expect(promptKind("Hello")).toBeNull();
  });

  it("answers only its key, with the fixed replies", async () => {
    const gateway = await startDemoGateway("sk-demo-test");
    try {
      const post = (path: string, body: BodyInit, key = "sk-demo-test") =>
        fetch(`${gateway.baseUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body });
      const title = (await (await post("/responses", JSON.stringify({ input: "titles for coding tasks" }))).json()) as {
        output: Array<{ content: Array<{ text: string }> }>;
      };
      expect(title.output[0]?.content[0]?.text).toBe(DEMO_REPLIES.title);
      const commit = (await (await post("/chat/completions", JSON.stringify({ messages: "Write a concise git commit message" }))).json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(commit.choices[0]?.message.content).toBe(DEMO_REPLIES.commit);
      const form = new FormData();
      form.set("model", "codex/transcribe");
      form.set("file", new Blob([new Uint8Array(demoWav(0.1))], { type: "audio/wav" }), "dictation.wav");
      expect(await (await post("/audio/transcriptions", form)).json()).toEqual({ text: DEMO_REPLIES.transcript });
      expect(gateway.served).toEqual({ title: 1, commit: 1, transcript: 1 });

      expect((await post("/responses", "{}", "sk-other")).status).toBe(401);
      expect((await post("/responses", JSON.stringify({ input: "Hello" }))).status).toBe(400);
      expect((await post("/models", "{}")).status).toBe(404);
      expect(gateway.refused).toHaveLength(3);
    } finally {
      await gateway.close();
    }
  });
});
