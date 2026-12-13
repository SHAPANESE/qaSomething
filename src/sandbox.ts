import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";

export interface Sandbox {
  repoPath: string;
  image: string;
}

const LOCAL_IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/;

function inside(root: string, file: string): string {
  const relative = path.relative(root, file);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Sandbox input must stay inside the repository.");
  }
  return relative;
}

export async function existingSandbox(repoPath: string): Promise<Sandbox | undefined> {
  if (path.basename(repoPath) !== "repo" || !path.basename(path.dirname(repoPath)).startsWith("qa-sandbox-"))
    return;
  const marker = path.join(path.dirname(repoPath), "image.txt");
  const image = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (image === undefined) return;
  if (!LOCAL_IMAGE.test(image)) throw new Error("The sandbox image marker is invalid.");
  return { repoPath, image };
}

export async function createSandbox(
  repoPath: string,
  authState?: string,
  requiredFiles: string[] = [],
): Promise<Sandbox> {
  const image = process.env["QA_AGENT_SANDBOX_IMAGE"];
  if (!image || !LOCAL_IMAGE.test(image)) {
    throw new Error(
      "Set QA_AGENT_SANDBOX_IMAGE to a locally built Docker image before running an exploration. See README → Safety.",
    );
  }
  await execa("docker", ["image", "inspect", image], { stdout: "ignore" }).catch(() => {
    throw new Error(`Docker cannot open local sandbox image ${image}. Exploration did not run.`);
  });
  const source = await realpath(repoPath);
  const tracked = await execa("git", ["ls-files", "-z", "--cached", "--deduplicate", "--", "."], {
    cwd: source,
    stripFinalNewline: false,
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "qa-sandbox-"));
  const target = path.join(root, "repo");
  await mkdir(target);
  const files = [...tracked.stdout.split("\0").filter(Boolean), ...requiredFiles];
  if (authState !== undefined) {
    if (path.isAbsolute(authState))
      throw new Error("Sandbox storageState must be repo-relative and contain only test credentials.");
    files.push(authState);
  }
  for (const file of new Set(files)) {
    // Never copy local configuration secrets or linked files into the container.
    if (
      file !== authState &&
      /(?:^|[/\\])(?:\.env(?:\.[^/\\]*)?|\.npmrc|\.netrc|\.gitconfig)(?:$|[/\\])/i.test(file)
    )
      continue;
    const input = path.resolve(source, file);
    const relative = inside(source, input);
    const stat = await lstat(input).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && file !== authState && !requiredFiles.includes(file)) return undefined;
      throw error;
    });
    if (!stat?.isFile()) {
      if (file === authState) throw new Error("Sandbox storageState must be a regular file.");
      if (requiredFiles.includes(file))
        throw new Error(`Required sandbox input must be a regular file: ${file}`);
      continue;
    }
    const actual = await realpath(input);
    if (path.relative(input, actual) !== "") throw new Error("Sandbox input contains a linked directory.");
    const output = path.join(target, relative);
    await mkdir(path.dirname(output), { recursive: true });
    await copyFile(input, output);
  }
  await writeFile(path.join(root, "image.txt"), image, "utf8");
  return { repoPath: target, image };
}

async function assertRegularTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await assertRegularTree(file);
    else if (!entry.isFile())
      throw new Error("Sandbox output contains a linked or special file. Discard this isolated workspace.");
  }
}

export async function runSandboxed(
  sandbox: Sandbox,
  program: string,
  args: string[],
  timeout: number,
  writable: string[] = [],
) {
  const name = `qa-run-${randomUUID()}`;
  const mounts: string[] = [];
  const directories = [
    ...new Set(writable.map((dir) => (dir === ".qa-agent" ? ".qa-agent/task-work" : dir))),
  ];
  for (const dir of [...directories, "node_modules", "test-results"]) {
    const local = path.resolve(sandbox.repoPath, dir);
    const relative = inside(sandbox.repoPath, local).split(path.sep).join("/");
    if (
      relative === ".git" ||
      relative.startsWith(".git/") ||
      relative === ".qa-agent/auth" ||
      relative.startsWith(".qa-agent/auth/")
    ) {
      throw new Error("Sandbox output cannot include the source-control or test credentials directory.");
    }
    await mkdir(local, { recursive: true });
    if (path.relative(local, await realpath(local)) !== "")
      throw new Error("Sandbox output directory cannot be a link.");
    if (directories.includes(dir)) {
      await assertRegularTree(local);
      mounts.push("--mount", `type=bind,source=${local},target=/workspace/${relative}`);
    }
  }
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const writableTmpfs = `uid=${uid},gid=${gid},mode=0755`;
  const setup =
    'set -e; for item in /opt/qa/node_modules/* /opt/qa/node_modules/.bin; do [ ! -e "$item" ] || ln -s "$item" node_modules/; done; exec "$@"';
  try {
    return await execa(
      "docker",
      [
        "run",
        "--rm",
        "--name",
        name,
        "--pull=never",
        "--init",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user",
        `${uid}:${gid}`,
        "--pids-limit=256",
        "--memory=2g",
        "--shm-size=256m",
        "--tmpfs",
        "/tmp:exec,mode=1777",
        "--tmpfs",
        `/workspace/node_modules:exec,${writableTmpfs}`,
        "--tmpfs",
        `/workspace/test-results:${writableTmpfs}`,
        "--env",
        "HOME=/tmp",
        "--env",
        "PATH=/opt/qa/node_modules/.bin:/usr/local/bin:/usr/bin:/bin",
        "--mount",
        `type=bind,source=${sandbox.repoPath},target=/workspace,readonly`,
        ...mounts,
        "--workdir",
        "/workspace",
        "--entrypoint",
        "bash",
        sandbox.image,
        "-c",
        setup,
        "qa-isolated",
        program,
        ...args,
      ],
      { timeout, reject: false, maxBuffer: 64 * 1024 * 1024 },
    );
  } finally {
    await execa("docker", ["rm", "-f", name], { reject: false, timeout: 5_000 });
    for (const dir of directories) {
      await assertRegularTree(path.resolve(sandbox.repoPath, dir));
    }
  }
}
