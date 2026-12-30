import type { AppDatabase } from "@/db";

/** Shared mailboxes are available on this installation regardless of stored license rows. */
export async function isTeamMailboxSharingEnabled(_db: AppDatabase): Promise<boolean> {
	return true;
}
