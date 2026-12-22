import { readFileSync } from "node:fs";

const GRADLE = "android/app/build.gradle";
const APPLICATION_ID = /applicationId\s+["']([^"']+)["']/;

export class Refused extends Error {}

export function applicationId(): string {
  const [, id] = APPLICATION_ID.exec(readFileSync(GRADLE, "utf8")) ?? [];
  if (id === undefined) throw new Refused(`${GRADLE} names no applicationId`);
  return id;
}
