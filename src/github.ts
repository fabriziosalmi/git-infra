import { execFileSync } from 'node:child_process';

export interface GithubRepo {
  name: string;
  isFork: boolean;
  isArchived: boolean;
  isPrivate: boolean;
  url: string;
}

/**
 * The repos a GitHub account owns. Read through `gh`, which already holds the token:
 * git-infra never asks for credentials of its own.
 */
export function listGithubRepos(owner: string): GithubRepo[] {
  // It goes on the command line of gh, where "--web" would be an option.
  if (!/^[a-z0-9][\w-]*$/i.test(owner)) throw new Error(`"${owner}" is not the name of a GitHub account`);
  let out: string;
  try {
    out = execFileSync('gh', ['repo', 'list', owner, '--limit', '10000', '--json', 'name,isFork,isArchived,isPrivate,url'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    throw new Error(`cannot read the repos of ${owner} from GitHub with "gh": ${(err as Error).message}`);
  }
  return JSON.parse(out) as GithubRepo[];
}
