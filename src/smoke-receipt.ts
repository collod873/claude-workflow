import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const receiptPath = (aab: string) => `${aab}.smoked`;

const digest = (bundle: Buffer) => createHash("sha256").update(bundle).digest("hex");

export const markSmoked = (aab: string, bundle: Buffer) => writeFileSync(receiptPath(aab), `${digest(bundle)}\n`);

export const wasSmoked = (aab: string, bundle: Buffer) => existsSync(receiptPath(aab)) && readFileSync(receiptPath(aab), "utf8").trim() === digest(bundle);
