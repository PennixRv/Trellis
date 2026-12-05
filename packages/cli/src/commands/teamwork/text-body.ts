import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

export interface TeamworkSessionTextBodyOptions {
  text?: string;
  stdin?: boolean;
  textFile?: string;
}

interface ResolveTeamworkSessionTextBodyOptions {
  required: boolean;
  missingMessage: string;
  emptyMessage: string;
}

export async function resolveTeamworkSessionTextBody(
  opts: TeamworkSessionTextBodyOptions,
  resolveOpts: ResolveTeamworkSessionTextBodyOptions,
): Promise<string | undefined> {
  const raw = await readTeamworkSessionTextBody(opts);
  if (raw === undefined) {
    if (resolveOpts.required) throw new Error(resolveOpts.missingMessage);
    return undefined;
  }

  const text = raw.trimEnd();
  if (!text) throw new Error(resolveOpts.emptyMessage);
  return text;
}

async function readTeamworkSessionTextBody(
  opts: TeamworkSessionTextBodyOptions,
): Promise<string | undefined> {
  if (opts.text !== undefined && opts.text !== "") return opts.text;
  if (opts.textFile) return fs.readFileSync(opts.textFile, "utf-8");
  if (opts.stdin) return await readStdin();
  return undefined;
}

async function readStdin(): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let buf = "";
    const decoder = new StringDecoder("utf8");
    const onData = (chunk: Buffer | string): void => {
      buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
    };
    const cleanup = (): void => {
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(buf + decoder.end());
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };

    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
  });
}
