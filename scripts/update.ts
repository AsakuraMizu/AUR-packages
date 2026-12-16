import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

/**
 * PKGBUILD variables to set for the latest version, `pkgver` included.
 * A change that keeps `pkgver` is an upstream rebuild and bumps `pkgrel`.
 */
type Vars = Record<string, string>;
type Source = (pkgbuild: string) => Promise<Vars>;

const fetchJson = async <T>(url: string, headers?: HeadersInit) => {
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: ${res.status}`);
  }
  return (await res.json()) as T;
};

const variable = (name: string) => new RegExp(`^${name}=(.*)$`, 'm');

const read = (pkgbuild: string, name: string) => {
  const value = variable(name).exec(pkgbuild)?.[1];
  if (value === undefined) {
    throw new Error(`PKGBUILD has no ${name}`);
  }
  return value;
};

const defold: Source = async (pkgbuild) => {
  const channel = read(pkgbuild, '_channel');
  const info = await fetchJson<{ version: string; sha1: string }>(
    `https://d.defold.com/${channel}/info.json`,
  );
  return {
    _sha1: info.sha1,
    pkgver: info.version,
  };
};

interface Release {
  tag_name: string;
  prerelease: boolean;
  assets: { name: string }[];
}

/**
 * The newest stable release of `repo` that has every asset `assets` names
 * for its version: upstreams may publish releases for other platforms only.
 */
const githubRelease =
  (repo: string, assets: (version: string) => string[]): Source =>
  async () => {
    const token = process.env.GITHUB_TOKEN;
    const releases = await fetchJson<Release[]>(
      `https://api.github.com/repos/${repo}/releases`,
      {
        Accept: 'application/vnd.github+json',
        ...(token && { Authorization: `Bearer ${token}` }),
      },
    );
    for (const release of releases) {
      const version = release.tag_name.replace(/^v/, '');
      const names = new Set(release.assets.map((asset) => asset.name));
      if (
        !release.prerelease &&
        assets(version).every((name) => names.has(name))
      ) {
        return { pkgver: version };
      }
    }
    throw new Error(`No recent release of ${repo} has the required assets`);
  };

const packages: Record<string, Source> = {
  'defold-bin': defold,
  'learnx-bin': githubRelease('robertying/learnX', (version) => [
    `learnX-linux-amd64-v${version}.deb`,
    `learnX-linux-arm64-v${version}.deb`,
  ]),
};

const {
  values: { pkg, list },
} = parseArgs({
  options: {
    pkg: { type: 'string' },
    list: { type: 'boolean' },
  },
});

if (list) {
  console.log(JSON.stringify(Object.keys(packages)));
  process.exit();
}
if (!pkg || !Object.hasOwn(packages, pkg)) {
  throw new Error(
    `Pass --list, or --pkg with one of: ${Object.keys(packages).join(', ')}`,
  );
}

const path = `${pkg}/PKGBUILD`;
const pkgbuild = await readFile(path, 'utf8');
const vars = await packages[pkg](pkgbuild);
let updated = pkgbuild;
for (const [name, value] of Object.entries(vars)) {
  read(pkgbuild, name);
  updated = updated.replace(variable(name), () => `${name}=${value}`);
}
const changed = updated !== pkgbuild;
const pkgrel =
  vars.pkgver === read(pkgbuild, 'pkgver')
    ? Number(read(pkgbuild, 'pkgrel')) + 1
    : 1;
if (changed) {
  updated = updated.replace(variable('pkgrel'), `pkgrel=${pkgrel}`);
  await writeFile(path, updated);
}

if (process.env.GITHUB_OUTPUT) {
  await appendFile(
    process.env.GITHUB_OUTPUT,
    `version=${vars.pkgver}-${pkgrel}\nchanged=${changed}\n`,
  );
}
