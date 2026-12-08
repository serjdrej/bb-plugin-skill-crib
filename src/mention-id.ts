export const SKILL_MENTION_PROVIDER_ID = "skill";

const LIBRARY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type MentionItemTarget =
  | { kind: "thread"; threadId: string }
  | { kind: "project"; projectId: string }
  | { kind: "global" };

export interface DecodedMentionItemId {
  target: MentionItemTarget;
  libraryId: string;
  skillId: string;
}

export function resolveMentionTarget(context: {
  threadId?: string | null;
  projectId?: string | null;
}): MentionItemTarget {
  if (context.threadId) {
    return { kind: "thread", threadId: context.threadId };
  }
  if (context.projectId) {
    return { kind: "project", projectId: context.projectId };
  }
  return { kind: "global" };
}

/**
 * Encodes a mention item id guaranteed to contain NO `:` characters (the host
 * namespaces wire ids as `<providerId>:<itemId>`).
 */
export function encodeSkillMentionItemId(
  target: MentionItemTarget,
  libraryId: string,
  skillId: string,
): string {
  const encodedSkill = skillId
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const encodedLib = encodeURIComponent(libraryId);

  switch (target.kind) {
    case "thread":
      return `t/${encodeURIComponent(target.threadId)}/${encodedLib}/${encodedSkill}`;
    case "project":
      return `p/${encodeURIComponent(target.projectId)}/${encodedLib}/${encodedSkill}`;
    case "global":
      return `g/${encodedLib}/${encodedSkill}`;
  }
}

function safeDecodeSegment(raw: string): string | null {
  if (raw.length === 0) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function decodeSkillMentionItemId(itemId: string): DecodedMentionItemId | null {
  if (typeof itemId !== "string" || itemId.length === 0) return null;
  const parts = itemId.split("/");
  const kind = parts[0];

  let target: MentionItemTarget;
  let libraryIndex: number;
  if (kind === "t") {
    if (parts.length < 4) return null;
    const threadId = safeDecodeSegment(parts[1]!);
    if (!threadId) return null;
    target = { kind: "thread", threadId };
    libraryIndex = 2;
  } else if (kind === "p") {
    if (parts.length < 4) return null;
    const projectId = safeDecodeSegment(parts[1]!);
    if (!projectId) return null;
    target = { kind: "project", projectId };
    libraryIndex = 2;
  } else if (kind === "g") {
    if (parts.length < 3) return null;
    target = { kind: "global" };
    libraryIndex = 1;
  } else {
    return null;
  }

  const libraryId = safeDecodeSegment(parts[libraryIndex]!);
  if (!libraryId || !LIBRARY_ID_RE.test(libraryId)) return null;

  const skillSegments: string[] = [];
  for (let i = libraryIndex + 1; i < parts.length; i += 1) {
    const decoded = safeDecodeSegment(parts[i]!);
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return null;
    }
    skillSegments.push(decoded);
  }
  if (skillSegments.length === 0) return null;

  return {
    target,
    libraryId,
    skillId: skillSegments.join("/"),
  };
}
