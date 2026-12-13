import { lstat, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const agentRoles = ["planner", "explorer", "verifier"] as const;
export const agentFormats = ["claude", "codex", "both"] as const;
export type AgentRole = (typeof agentRoles)[number];
export type AgentFormat = (typeof agentFormats)[number];

const roles = {
  planner: {
    description: "Turn a ticket or acceptance criteria into a risk-ranked QA plan for this project.",
    tools: "Read, Glob, Grep, Write, Edit",
    instructions: [
      "Use the project's QA planning checklist when available.",
      "Map each acceptance criterion to an observable outcome and identify unanswered product questions.",
      "Put one focused task in qa-tasks/<id>.json using version: 1, id, goal, target, oracle, and any needed oracleChecks, evidence, and safety settings.",
      "For a full feature, use qa-features/<id>.json with version: 1, id, goal, and acceptanceCriteria entries with id and text.",
      "Rank the cases by risk. Return the manifest paths, the agreed outcomes, and gaps that require the QA's decision. Leave execution to the QA.",
    ],
  },
  explorer: {
    description:
      "Explore a scoped product flow in an isolated test environment and capture reproducible evidence.",
    tools: "Read, Glob, Grep, Bash",
    instructions: [
      "Use the project's exploration guidance when available.",
      "Start with the QA's chosen task manifest in qa-tasks/ and confirm the target, actor, expected outcome, and allowed actions.",
      "Use qa-agent task explore with the configured model, --supervised, and --json. Let QASomething enforce isolation, request limits, and approval checkpoints.",
      "When a checkpoint pauses, return its approval details and workspace to the QA. Never approve on the QA's behalf or bypass a failing preflight.",
      "Hand off repoPath, replayTaskFile, verification, and the evidence links from the JSON result. Leave the final verdict to the verifier and the QA.",
    ],
  },
  verifier: {
    description: "Replay a QA task or review its saved evidence before recommending a verdict.",
    tools: "Read, Glob, Grep, Bash",
    instructions: [
      "Use the project's replay and finding review guidance when available.",
      "Read the expected outcome and the run's result.json, report.md, and attempt logs before drawing a conclusion.",
      "If the QA requests a replay, use qa-agent task run on the reported replay manifest and its original isolated workspace. Use the checked test and mutation proof as written.",
      "Distinguish a verified result, a repeated failure of the same assertion, and an inconclusive run. Cite the exact attempt, action, assertion, or request for each finding.",
      "Return the verdict and open coverage gaps to the QA. Leave sign-off, filing, and publication to the QA.",
    ],
  },
} satisfies Record<AgentRole, { description: string; tools: string; instructions: string[] }>;

const common = [
  "Read this project's QA configuration, relevant docs, and acceptance criteria before starting. Keep application source unchanged.",
  "Use only approved test environments and test data. Respect the task's safety and supervision policies and keep credentials out of manifests and reports.",
  "Report what you observed, what you inferred, and what remains uncertain. Ask the QA for missing approval or evidence.",
];

function localFile(repo: string, file: string): string {
  const relative = path.relative(repo, file);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error("The agent brief must be inside the project.");
  }
  return relative.split(path.sep).join("/");
}

async function agentDirectory(repo: string, provider: "claude" | "codex"): Promise<string> {
  let current = repo;
  const root = { claude: ".claude", codex: ".codex" }[provider];
  for (const segment of [root, "agents"]) {
    current = path.join(current, segment);
    await mkdir(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(current)).isDirectory())
      throw new Error(`Agent directory must be a real directory: ${current}`);
  }
  return current;
}

export async function createProjectAgents(options: {
  repoPath: string;
  format: AgentFormat;
  role?: AgentRole;
  name?: string;
  brief?: string;
}): Promise<Array<{ file: string; status: "created" | "exists" }>> {
  const { format, role, name } = options;
  if (name !== undefined && role === undefined) throw new Error("Choose one --role when setting --name.");
  if (
    name !== undefined &&
    (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) ||
      name.length > 63 ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name))
  ) {
    throw new Error(
      "Agent names must be 1–63 lowercase letters, digits, or hyphens and start with a letter.",
    );
  }
  const repo = await realpath(path.resolve(options.repoPath));
  let brief: string | undefined;
  if (options.brief !== undefined) {
    const file = await realpath(path.resolve(repo, options.brief));
    brief = localFile(repo, file);
    if (path.extname(brief).toLowerCase() !== ".md" || !(await stat(file)).isFile()) {
      throw new Error("The agent brief must be a Markdown file inside the project.");
    }
  }

  const providers = format === "both" ? (["claude", "codex"] as const) : [format];
  const directories = await Promise.all(
    providers.map(async (provider) => ({ provider, directory: await agentDirectory(repo, provider) })),
  );
  const result: Array<{ file: string; status: "created" | "exists" }> = [];
  for (const { provider, directory } of directories) {
    for (const selected of role === undefined ? agentRoles : [role]) {
      const { description, instructions, tools } = roles[selected];
      const agent = name ?? `qa-${selected}`;
      const body = [
        `You are the QA ${selected} for this project.`,
        ...(brief === undefined
          ? []
          : [`Read the project QA brief at ${JSON.stringify(brief)} for the scope and criteria.`]),
        "",
        ...[...common, ...instructions].map((line) => `- ${line}`),
      ].join("\n");
      const ext = provider === "claude" ? "md" : "toml";
      const content =
        provider === "claude"
          ? `---\nname: ${agent}\ndescription: ${JSON.stringify(description)}\ntools: ${tools}\nmodel: inherit\n---\n\n${body}\n`
          : `name = ${JSON.stringify(agent)}\ndescription = ${JSON.stringify(description)}\ndeveloper_instructions = """\n${body.replace(/[\\"]/g, "\\$&")}\n"""\n`;
      const file = path.join(directory, `${agent}.${ext}`);
      const status = await writeFile(file, content, { encoding: "utf8", flag: "wx" })
        .then(() => "created" as const)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") return "exists" as const;
          throw error;
        });
      result.push({ file: path.relative(repo, file).split(path.sep).join("/"), status });
    }
  }
  return result;
}
