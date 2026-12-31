/** The hash a repository names its objects with. Git cannot fetch between repositories of different formats. */
export type ObjectFormat = "sha1" | "sha256";

/** The format of the repository that a full object name (40 or 64 hex digits) comes from. */
export function objectFormatOf(objectName: string): ObjectFormat {
	return objectName.length === 64 ? "sha256" : "sha1";
}
