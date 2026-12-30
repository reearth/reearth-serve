import { encodeCursor, type Page } from "../../page";
import type { MemberStore } from "../repository";

export async function listMembers(store: MemberStore, workspaceId: string, page: Page) {
  const { members, cursor } = await store.list(workspaceId, page);
  return cursor ? { members, cursor: encodeCursor(cursor) } : { members };
}
