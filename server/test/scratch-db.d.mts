/** A private, migrated database for one test file. Load server modules dynamically after calling it. */
export function useScratchDatabase(prefix: string): Promise<{ url: string; directory: string; close(): Promise<void> }>;
/** Throws when rows that only the memory-access suites create are in the shared suite database. */
export function assertSuiteDatabaseUntouched(previousUrl: string | undefined): void;
