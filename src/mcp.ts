import { VERSION } from './version.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import * as core from './core.js';
import { WITHOUT_ENV_ALIAS } from './legacy.js';
import { ADD_ENV, ENV_QUESTIONS, QUESTIONS, REMOVE_ENV } from './questions.js';

const repoArg = {
  repo: {
    type: 'string',
    description: 'Name of the repo, or its absolute path. If omitted, the repo of the current working directory is used.',
  },
} as const;

const TOOLS = [
  {
    name: 'infra_where_to_test',
    description:
      'WHERE THIS REPO CAN BE TESTED BEFORE IT IS RELEASED on GitHub/GitLab: the list of the real environments declared for it (Proxmox VM, LXC container, docker, local mac, k8s), how to reach them, their architecture, and the exact test command to run there. Call it BEFORE you propose a release, a tag, a merge or a deploy, and every time the user asks where to test. If there is no environment, do NOT invent one: ask the user and save the answer with infra_answer.',
    inputSchema: { type: 'object', properties: { ...repoArg }, additionalProperties: false },
  },
  {
    name: 'infra_where',
    description:
      'Where the infrastructure of a repo is: status (0 = not defined, 1 = defined), exact CI instance (host of the forge, e.g. gitlab.example.com) and pipeline file, environments it runs in, real git remotes, evidence files on the disk, and warnings about inconsistencies. Call it when you need to know how a repo is deployed, where it runs or on which instance it lives.',
    inputSchema: { type: 'object', properties: { ...repoArg }, additionalProperties: false },
  },
  {
    name: 'infra_status',
    description: 'Complete registry entry of a repo (all fields, scan evidence, required questions still open).',
    inputSchema: { type: 'object', properties: { ...repoArg }, additionalProperties: false },
  },
  {
    name: 'infra_list',
    description: 'Lists the repos of the registry. Filters: status (0/1), kind of infra, free text, or only those with unconfirmed evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'number', enum: [0, 1], description: '0 = infra not defined, 1 = defined' },
        decommissioned: { type: 'boolean', description: 'true = only the decommissioned repos; they are left out by default.' },
        kind: { type: 'string', description: 'e.g. ci-gitlab, ci-github, docker-compose, terraform, kubernetes, cloudflare, systemd' },
        query: { type: 'string', description: 'free text on the name, the CI provider and the kinds of evidence' },
        candidates: { type: 'boolean', description: 'only repos at 0 still to be filled in: the scan found evidence of infra, or an environment is half described' },
        without_env: { type: 'boolean', description: 'only repos that were judged and have NO environment to be tested in: there the 0 is an answer, not an open question' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'infra_scan',
    description: 'Scans the disk again and refreshes the evidence (CI files, compose, terraform, systemd, proxy...). It never raises a status by itself: that takes human confirmation through infra_answer.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'Name of the repo, or its absolute path. If omitted, ALL the repos under the root are scanned.' } }, additionalProperties: false },
  },
  {
    name: 'infra_interview',
    description:
      "Questions still open for a repo. A question can carry 'suggestion' (a guess of the scanner) and 'research' (where to look to draft a proposal). PROTOCOL: for each question, first really look (read the files it names, the Makefile, the pipeline, ~/.ssh/config), then propose ONE concrete answer to the user, say where you got it from, and ask for confirmation. Save with infra_answer only what the user confirmed or corrected. If the search gives nothing solid, just ask: an open question is better than invented data.",
    inputSchema: { type: 'object', properties: { ...repoArg }, additionalProperties: false },
  },
  {
    name: 'infra_answer',
    description:
      'Records the answers CONFIRMED by the user. Do not save a deduction of yours without having shown it and received a yes: the registry is only worth something if it can be trusted. When the required fields are covered and at least one environment says how to test, the status becomes 1. Returns next_questions: the questions still open (answering ci.provider or adding an environment unlocks more).',
    inputSchema: {
      type: 'object',
      properties: {
        ...repoArg,
        answers: {
          type: 'object',
          description:
            `Map of field -> value. Fields of the repo: ${QUESTIONS.map((q) => q.id).join(', ')}. ` +
            `Fields of each environment (N = index, 0-based): ${ENV_QUESTIONS.map((q) => `envs.N.${q.field}`).join(', ')}. ` +
            `To add an environment use "${ADD_ENV}" with its name (dev, stage, prod, integration, lab...): it creates the environment and unlocks its questions. ` +
            `To delete one use "${REMOVE_ENV}" with its name.`,
          additionalProperties: { type: ['string', 'array'] },
        },
        skip: { type: 'array', items: { type: 'string' }, description: 'Fields the user said not to ask about again.' },
      },
      required: ['answers'],
      additionalProperties: false,
    },
  },
  {
    name: 'infra_decommission',
    description:
      'Marks a repo as DECOMMISSIONED: it must not be tested, deployed or released any more, and the interview stops asking about its infra. Use it when the user says that a repo is dead, archived or decommissioned. undo=true makes it active again. The scan recognises by itself the repos that already have an archive in decomm/.',
    inputSchema: {
      type: 'object',
      properties: {
        ...repoArg,
        note: { type: 'string', description: "Why it is decommissioned, in the user's words." },
        undo: { type: 'boolean', description: 'Makes active again a repo that was decommissioned by mistake.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'infra_clear',
    description: 'Deletes the human answers of a repo and takes it back to status 0 (the scan evidence stays).',
    inputSchema: { type: 'object', properties: { ...repoArg }, required: [], additionalProperties: false },
  },
  {
    name: 'infra_summary',
    description: 'Overall counts: how many repos have their infra defined (1), how many only have evidence, how many are empty; path of the registry.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function text(payload: unknown) {
  return { content: [{ type: 'text' as const, text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }] };
}

interface Property { type: string | string[]; enum?: readonly unknown[]; items?: { type: string } }

/**
 * The schema is what the model was told, and nothing but this checks it. A name it does not
 * have ("repo_name") or a value of another type would be ignored, and then `infra_clear`
 * would delete the answers of the repo the server was started in.
 */
function checkArguments(tool: (typeof TOOLS)[number], given: unknown): Record<string, unknown> {
  if (given === undefined) given = {};
  if (typeof given !== 'object' || given === null || Array.isArray(given)) throw new core.InputError('the arguments must be an object');
  const properties = tool.inputSchema.properties as unknown as Record<string, Property>;
  const a = given as Record<string, unknown>;
  for (const [k, v] of Object.entries(a)) {
    if (tool.name === 'infra_list' && k === WITHOUT_ENV_ALIAS) continue;
    const p = Object.hasOwn(properties, k) ? properties[k] : undefined;
    if (!p) throw new core.InputError(`unknown argument "${k}" for ${tool.name}: nothing was done. Arguments: ${Object.keys(properties).join(', ') || 'none'}`);
    const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    if (type !== p.type || (p.enum && !p.enum.includes(v))) {
      throw new core.InputError(`"${k}" must be ${p.enum ? `one of ${p.enum.join(', ')}` : `of type ${p.type}`}, not ${JSON.stringify(v)}: nothing was done`);
    }
  }
  for (const k of (tool.inputSchema as { required?: readonly string[] }).required ?? []) {
    if (a[k] === undefined) throw new core.InputError(`"${k}" is required: nothing was done`);
  }
  return a;
}

export async function startMcp(): Promise<void> {
  const server = new Server(
    { name: 'git-infra', version: VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Registry of the infrastructure of each repo: where each repo can be TESTED before it is released, and how its CI works.\n\n' +
        'Status 0 = no infra defined; 1 = there is at least one real environment with its test command, confirmed by a human.\n\n' +
        'Rules:\n' +
        '1. Before you propose a release, a tag, a merge or a deploy, call infra_where_to_test and tell the user where and how to test.\n' +
        '2. For "how is X deployed", "which CI does X use", "where does X run": infra_where.\n' +
        '3. If the information is missing, call infra_interview and work like this, one question at a time:\n' +
        "   a) really LOOK: the 'research' field of a question says where (Makefile, pipeline, compose, ~/.ssh/config, other registered repos).\n" +
        '   b) PROPOSE a concrete answer to the user and say where you got it from ("the Makefile has an e2e target, so the command would be `make e2e`: do you confirm?").\n' +
        '   c) SAVE with infra_answer only after the confirmation or the correction. Never invent hosts, environments or commands; never read or report the values of secrets.\n' +
        '4. A decommissioned repo is not tested and not released: if the user says that it is dead or archived, call infra_decommission instead of asking further.\n' +
        '5. Do not guess the forge instance: gitlab.com and the self-hosted instances are different systems. Use the git remotes reported by infra_where.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = TOOLS.find((t) => t.name === req.params.name);
    if (!tool) return { content: [{ type: 'text' as const, text: `Unknown tool: ${req.params.name}` }], isError: true };
    try {
      const a = checkArguments(tool, req.params.arguments);
      const repo = a.repo as string | undefined;
      switch (req.params.name) {
        case 'infra_where_to_test':
          return text(core.whereToTest(repo) ?? { error: 'repo not found in the registry; run infra_scan' });
        case 'infra_where':
          return text(core.where(repo) ?? { error: 'repo not found in the registry; run infra_scan' });
        case 'infra_status':
          return text(core.show(repo) ?? { error: 'repo not found in the registry; run infra_scan' });
        case 'infra_list':
          return text(core.list({
            status: a.status as 0 | 1 | undefined,
            kind: a.kind as string | undefined,
            query: a.query as string | undefined,
            candidates: a.candidates as boolean | undefined,
            judgedNoEnv: (a.without_env ?? a[WITHOUT_ENV_ALIAS]) as boolean | undefined,
            decommissioned: a.decommissioned as boolean | undefined,
          }));
        case 'infra_scan': {
          const r = await core.scan({ repo });
          if (repo && r.scanned === 0) return text({ error: `repo not found on the disk, under ${r.root}` });
          return text({ root: r.root, scanned: r.scanned, changed: r.changed, summary: core.summary() });
        }
        case 'infra_interview':
          return text(core.interview(repo) ?? { error: 'repo not found in the registry; run infra_scan' });
        case 'infra_answer': {
          const saved = core.answer(repo, a.answers as Record<string, string | string[]>, (a.skip ?? []) as string[]);
          if (!saved) return text({ error: 'repo not found' });
          // Answering ci.provider unlocks the CI questions, so hand back what is still open.
          const next = core.interview(saved.name);
          return text({ repo: saved, next_questions: next?.pending ?? [] });
        }
        case 'infra_decommission':
          return text(core.decommission(repo, a.note as string | undefined, Boolean(a.undo)) ?? { error: 'repo not found' });
        case 'infra_clear':
          return text(core.clear(repo) ?? { error: 'repo not found' });
        case 'infra_summary':
          return text(core.summary());
        default:
          return { content: [{ type: 'text' as const, text: `Unknown tool: ${req.params.name}` }], isError: true };
      }
    } catch (err) {
      return { content: [{ type: 'text' as const, text: `Error: ${(err as Error).message}` }], isError: true };
    }
  });

  await server.connect(new StdioServerTransport());
}
