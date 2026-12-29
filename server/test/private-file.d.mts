export function assertPrivateFile(file: string): void;
export function checkWindowsGrants(acl: {
  current: string;
  owner: string;
  grants: Array<{ sid: string; rights: number }>;
}): void;
