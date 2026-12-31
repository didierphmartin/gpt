import { CopilotCompile } from './CopilotCompile';
import { count, entries, keysOf, strtolower, strtoupper, strval, trim, preg_replace, values, empty as phpEmpty } from './php';

/**
 * The text an exported folder explains itself with, shared by every compile target: .env.example, and the
 * README sections whose facts do not depend on the target (requirements, getting the folder, installing,
 * configuring, the Start's run modes, running as a service). LangGraphPackage and CompiledPackage say what
 * their programs are and which files run them; the environment variables come from one place (their
 * envVariables()), so .env.example and the README name the same ones.
 * Ported from backend/src/AgentTeam/Services/PackageDocs.php.
 *
 * EnvVars, the environment a program reads: keys KEY => providers, decision KEY => URL_KEY, mcp url => slug,
 * model: what MODEL_NAME does, or null when the program does not read it, copilot: true when the program reaches
 * its models through GitHub Copilot (CopilotCompile), absent or false else.
 */
export type EnvVars = { keys: Map<string, string[]>; decision: Map<string, string>; mcp: any; model: string | null; copilot?: boolean };

/** head()'s about: the workflow's Description, its steps and the editor's server settings. */
export type ReadmeAbout = { description?: string; steps?: any; servers?: any };

export class PackageDocs {
  /** Where the editor keeps skills: a single file reads them from there (SYNERGYAI_SKILLS_DIR overrides). */
  static readonly EDITOR_SKILLS_DIR = '~/Documents/synergyAI/skills';

  /** .env.example: every variable the program reads, commented. optional: [what it does, "KEY=example"]. */
  static envExample(wfName: string, vars: EnvVars, optional: Array<[string, string]>): string {
    const L: string[] = [];
    L.push('# Environment of the workflow "' + wfName + '" -- copy this file to .env and fill it in.');
    L.push('# The program reads .env from its own folder only, never from the runner .env.');
    L.push('# A variable already set in the environment is never overridden.');
    L.push('');
    if (vars.copilot) {
      L.push('# GitHub Copilot: every model call goes through copilot_bridge.py, which the program starts itself.');
      L.push('# A GitHub token with Copilot access (GitHub Copilot\'s own sign-in, or a fine-grained token with');
      L.push('# "Copilot Requests"; a classic ghp_ token is ignored). Not set: the GitHub login of this machine (gh).');
      L.push('# ' + CopilotCompile.TOKEN_ENV + '=');
    } else if (vars.keys.size) {
      L.push('# API keys of the LLM providers this workflow uses');
      for (const [k, provs] of vars.keys) {
        L.push('# ' + provs.join(', '));
        L.push(`# ${k}=`);
      }
    } else {
      L.push('# No LLM provider is used by a node of this workflow.');
    }
    L.push('');
    if (vars.decision.size) {
      L.push('# Decision models the dispatchers may route with (each URL variable is optional: a gateway)');
      for (const [key, url] of vars.decision) {
        L.push(`# ${key}=`);
        L.push(`# ${url}=`);
      }
      L.push('');
    }
    if (count(vars.mcp)) {
      L.push('# MCP servers: the URL compiled in (change it if the server moved: no compile needed), and the HTTP');
      L.push('# headers the server needs (never compiled in)');
      for (const [url, slug] of entries(vars.mcp)) {
        const up = strtoupper(strval(slug));
        L.push(`MCP_URL_${up}=${url}`);
        L.push('# JSON object of HTTP headers, e.g. {"Authorization": "Bearer …"}');
        L.push(`# MCP_HEADERS_${up}=`);
      }
      L.push('');
    }
    L.push('# Optional');
    if (vars.model !== null) {
      L.push(`# ${vars.model}`);
      L.push('# MODEL_NAME=');
    }
    for (const [what, line] of optional) {
      L.push(`# ${what}`);
      L.push(`# ${line}`);
    }
    return L.join('\n') + '\n';
  }

  /**
   * The README from its title through "Configure": what the folder is, what it needs, how to get into it,
   * install the packages, fill in .env, and the MCP servers' own settings. intro: the opening paragraph, one line
   * per entry. about: the workflow's Description, its steps (GraphAnalyzer.docNodes rows in run order) and the
   * editor's server settings (serverSettings()).
   */
  static head(name: string, intro: string[], folder: string, vars: EnvVars, about: ReadmeAbout = {}): string[] {
    const L: string[] = [`# ${name}`, '', ...(vars.copilot ? PackageDocs.reachingTheModels() : []),
      ...PackageDocs.about(strval(about.description ?? ''), values(about.steps ?? []))];
    L.push('## This folder');
    L.push('');
    L.push(...intro);
    L.push('');
    L.push('## Requirements');
    L.push('');
    L.push(vars.copilot
      ? '- Python 3.11 or newer (`copilot_bridge.py` needs it). Check with `python3 --version`'
      : '- Python 3.10 or newer (the code uses `match` statements). Check with `python3 --version`');
    L.push('  (Windows: `py --version`).');
    if (vars.copilot) {
      L.push('- A GitHub account with a Copilot plan (see **Reaching the models** above).');
    } else if (vars.keys.size) {
      L.push('- An API key for each LLM provider the workflow uses: '
        + [...vars.keys].map(([k, p]) => p.join(', ') + ` (\`${k}\`)`).join(', ') + '.');
    }
    if (count(vars.mcp)) {
      L.push('- Network access to the MCP server' + (count(vars.mcp) > 1 ? 's' : '') + ' it calls: '
        + keysOf(vars.mcp).map((u) => `<${u}>`).join(', ') + '.');
    }
    L.push('');
    L.push('## Get the folder');
    L.push('');
    L.push(`The export is a zip holding one folder, \`${folder}\`. Unzip it (Windows: right-click the zip, then`);
    L.push('"Extract All"), open a terminal and go into that folder: every command below runs from there.');
    L.push('');
    L.push('```sh');
    L.push(`cd ${folder}`);
    L.push('```');
    L.push('');
    L.push('## Install');
    L.push('');
    L.push('Create a virtual environment in the folder and install the packages of `requirements.txt` into it.');
    L.push('');
    L.push('macOS / Linux:');
    L.push('');
    L.push('```sh');
    L.push('python3 -m venv .venv');
    L.push('. .venv/bin/activate');
    L.push('pip install -r requirements.txt');
    L.push('```');
    L.push('');
    L.push('Windows (PowerShell or Command Prompt):');
    L.push('');
    L.push('```bat');
    L.push('py -m venv .venv');
    L.push('.venv\\Scripts\\activate');
    L.push('pip install -r requirements.txt');
    L.push('```');
    L.push('');
    L.push('In each new terminal, activate the environment again (`. .venv/bin/activate`; Windows:');
    L.push('`.venv\\Scripts\\activate`) before the commands below. Once it is active, `python` is the');
    L.push('environment\'s Python on every system.');
    L.push('');
    L.push('## Configure');
    L.push('');
    L.push('Copy the example environment file to `.env`:');
    L.push('');
    L.push('```sh');
    L.push('cp .env.example .env');
    L.push('```');
    L.push('');
    L.push('(Windows: `copy .env.example .env`.) Then edit `.env`: remove the `# ` in front of each variable you');
    L.push('set, and write its value after the `=`.');
    L.push('');
    if (vars.copilot) {
      L.push('- `' + CopilotCompile.TOKEN_ENV + '` -- the GitHub token the models are reached with; leave it out to use');
      L.push('  the GitHub login of this machine (see **Reaching the models** above).');
    } else if (vars.keys.size) {
      for (const [k, provs] of vars.keys) L.push(`- \`${k}\` -- required: the API key for ` + provs.join(', ') + '.');
    } else {
      L.push('- No API key: no node of this workflow calls an LLM provider.');
    }
    for (const [key, url] of vars.decision) {
      L.push(`- \`${key}\` -- optional: a decision model the dispatchers may route with (\`${url}\`: an optional gateway URL).`);
    }
    for (const [url, slug] of entries(vars.mcp)) {
      const up = strtoupper(strval(slug));
      L.push(`- \`MCP_HEADERS_${up}\` -- only if the MCP server at <${url}> needs HTTP headers: a JSON object,`);
      L.push(`  e.g. \`{"Authorization": "Bearer …"}\`. \`MCP_URL_${up}\` is already set to that URL; change it only if`);
      L.push('  the server moved (see **MCP servers** below).');
    }
    if (vars.model !== null) {
      L.push('- `MODEL_NAME` -- optional: ' + vars.model.charAt(0).toLowerCase() + vars.model.slice(1) + '.');
    }
    L.push('');
    L.push('The other variables in `.env.example` are optional. The program reads `.env` from its own folder; a');
    L.push('variable already set in the environment wins over `.env`.');
    L.push('');
    L.push(...PackageDocs.mcpServers(vars.mcp));
    L.push(...PackageDocs.serverSettings(values(about.servers ?? [])));
    return L;
  }

  /**
   * "Reaching the models", the first section of a Copilot-mode README (essential setup first): how the program
   * reaches the models and signs in. Never a token: only where one goes.
   */
  private static reachingTheModels(): string[] {
    const t = CopilotCompile.TOKEN_ENV;
    return [
      '## Reaching the models',
      '',
      'This program reaches its models through GitHub Copilot: each node uses its own model from your Copilot',
      'plan, with no provider API key. It starts `' + CopilotCompile.BRIDGE_FILE + '` (in this folder) by itself, on a free',
      'local port, and stops it when it exits.',
      '',
      'It signs in to GitHub with, in this order:',
      '',
      `1. \`${t}\` in this folder's \`.env\`: a GitHub token with Copilot access -- GitHub Copilot's own`,
      '   sign-in, or a fine-grained personal access token with the "Copilot Requests" permission',
      '   (github.com > Settings > Developer settings > Personal access tokens).',
      '   A classic token (`ghp_...`) is ignored.',
      '2. Else the GitHub account signed in on this machine with the GitHub CLI (`gh auth login`).',
      '',
      'The bridge keeps its state in `.copilot/` in this folder, session transcripts included: leave it out when',
      'you share or commit this folder (add `.copilot/` to `.gitignore`).',
      '',
      'A node\'s Thinking setting has no effect through GitHub Copilot: the bridge does not pass it to the model.',
      '',
    ];
  }

  /**
   * "What this workflow does", the README's first section: the workflow's Description, then the steps it runs
   * (Start and Output left out). steps: GraphAnalyzer.docNodes rows, in run order. (PackageDocs.php about.)
   */
  static about(description: string, steps: any[]): string[] {
    const L = ['## What this workflow does', ''];
    const d = trim(description.replace(/\r/g, ''));
    if (d !== '') {
      L.push(...d.split('\n'));
    } else {
      L.push('This workflow has no description yet: write one in the Description field of the workflow in the');
      L.push('editor, then compile again.');
    }
    L.push('');
    const rows = steps.filter((s: any) => !['start', 'output'].includes(s['type'] ?? ''));
    if (rows.length > 0) {
      L.push('From its Start node, it runs these steps in order:');
      L.push('');
      rows.forEach((s: any, i: number) => L.push(`${i + 1}. ` + PackageDocs.stepLine(s)));
      L.push('');
    }
    return L;
  }

  /** One step of "What this workflow does": **name** -- its kind, model, tools or servers, where it routes. */
  private static stepLine(s: any): string {
    const type = strval(s['type'] ?? '');
    const dispatch = values<any>(s['dispatch'] ?? []).map((t) => strval(t));
    const kind = type === 'code' ? 'code node' : type === 'playbook' ? 'playbook' : dispatch.length ? 'dispatcher' : 'agent';
    const bits = [kind];
    const model = trim(strval(s['provider'] ?? '') + ' ' + strval(s['model'] ?? ''));
    if (model !== '') bits.push(model);
    const tools = values<any>(s['tools'] ?? []).map((t) => strval(t)).filter((t) => t !== '' && t !== '0');
    if (tools.length) {
      bits.push(type === 'code'
        ? 'MCP servers: ' + tools.map((t) => t.replace(/\.\*$/, '')).join(', ')
        : 'tools: ' + tools.join(', '));
    }
    if (dispatch.length) bits.push('routes to one of: ' + dispatch.join(', '));
    const title = strval(s['playbook']?.['title'] ?? '');
    if (title !== '') bits.push('runs "' + title + '"');
    return '**' + PackageDocs.inline(strval(s['name'] ?? '')) + '** -- ' + PackageDocs.inline(bits.join('; ')) + '.';
  }

  /**
   * "MCP server settings": the private settings each MCP server reads where it runs, and the nodes that use it.
   * The editor reads them at compile time and sends them; a secret travels as its name only. None sent: no section.
   * servers: CompiledServerSettings.clean() shape.
   */
  static serverSettings(servers: any[]): string[] {
    if (servers.length === 0) return [];
    const L = ['## MCP server settings', ''];
    L.push('These MCP servers read private settings of their own; the program does not. In SynergyAI, enter them in');
    L.push('the **Server settings** tab of the node that uses the server. Where a server runs on its own, they go in');
    L.push('that server\'s `.env`. A secret is never written here: enter your own.');
    L.push('');
    for (const srv of servers) {
      L.push('### ' + PackageDocs.inline(strval(srv['name'] ?? '')));
      L.push('');
      const nodes = values<any>(srv['nodes'] ?? []).map((n) => strval(n)).filter((n) => n !== '' && n !== '0');
      if (nodes.length) {
        L.push('Used by: ' + nodes.map((n) => '**' + PackageDocs.inline(n) + '**').join(', ') + '.');
        L.push('');
      }
      const fields = values<any>(srv['fields'] ?? []).filter((f) => f !== null && typeof f === 'object' && (f['name'] ?? '') !== '');
      if (fields.length === 0) {
        L.push('This server declares no settings.');
        L.push('');
        continue;
      }
      L.push('| Setting | What it is | Required | Value when compiled |');
      L.push('|---|---|---|---|');
      for (const f of fields) {
        const value = !phpEmpty(f['secret']) ? '*secret: enter your own*'
          : (strval(f['value'] ?? '') !== '' ? '`' + strval(f['value']).replace(/`/g, "'") + '`' : '*not set yet*');
        L.push('| `' + strval(f['name']) + '` | ' + PackageDocs.cell(strval(f['label'] ?? '')) + ' | '
          + (!phpEmpty(f['required']) ? '**yes**' : 'no') + ' | ' + PackageDocs.cell(value) + ' |');
      }
      L.push('');
    }
    return L;
  }

  /** User text on one Markdown line: no line breaks (PCRE's \s is ASCII only). */
  private static inline(s: string): string {
    return trim(s.replace(/[ \t\n\v\f\r]+/g, ' '));
  }

  /** User text in a Markdown table cell: one line, no column break. */
  private static cell(s: string): string {
    return PackageDocs.inline(s).replace(/\|/g, '\\|');
  }

  /**
   * "MCP servers": the servers are not in this folder -- separate services the program calls over HTTP --
   * each one's compiled-in address, the variable that points the program at a moved server (no recompile),
   * and the one that carries its connection key. No server: no section. (PackageDocs.php mcpServers.)
   */
  static mcpServers(mcp: EnvVars['mcp']): string[] {
    const rows = entries(mcp);
    if (rows.length === 0) return [];
    const L = ['## MCP servers', ''];
    L.push('The MCP servers are not part of this folder: they are separate services, and the program calls them');
    L.push('over HTTP. Each must be running and reachable from where the program runs.');
    L.push('');
    L.push('| Server | Address compiled in | To point to another address | Connection key |');
    L.push('|---|---|---|---|');
    for (const [url, slug] of rows) {
      const up = strtoupper(strval(slug));
      L.push(`| ${PackageDocs.cell(strval(slug))} | \`${String(url).replace(/`/g, "'").replace(/\|/g, '\\|')}\` | \`MCP_URL_${up}\` | \`MCP_HEADERS_${up}\` |`);
    }
    L.push('');
    const first = strtoupper(strval(rows[0][1]));
    L.push('**A server moved** (another host, port or container): set its `MCP_URL_<SERVER>` in `.env` to the');
    L.push(`new address, e.g. \`MCP_URL_${first}=http://mcp.example.com:8790/mcp\`, and restart the program. No`);
    L.push('compile is needed: the address compiled in is only the default.');
    L.push('');
    L.push('**Connection key**: `MCP_HEADERS_<SERVER>` holds the HTTP headers the server needs, such as the key');
    L.push('of the connection made in SynergyAI. When the server refuses it (the connection was removed or made');
    L.push('again there), put the new key in `.env`, or compile again.');
    L.push('');
    return L;
  }

  /**
   * The intro note of an export that does not carry its skills (it reads them from the editor's folder);
   * none when the workflow uses no skill. skills: the skill folders, in first-use order.
   */
  static editorSkillsNote(skills: string[]): string[] {
    if (skills.length === 0) return [];
    const one = skills.length === 1;
    return ['', 'Its agents run the skill' + (one ? '' : 's') + ' ' + skills.map((d) => `\`${d}\``).join(', ')
      + ', read from `' + PackageDocs.EDITOR_SKILLS_DIR + '` (`SYNERGYAI_SKILLS_DIR` overrides): copy ' + (one ? 'it' : 'them'),
    'there, or export with "agents in separate files" for a folder that carries ' + (one ? 'it' : 'them') + '.'];
  }

  /**
   * The run modes of an entry file whose CLI picks one mode per launch (choose_mode: a flag, then a prompt
   * given on the command line, then the Start's mode). full: it has --watch, --once, --quiet and --verbose
   * (a swarm's workflow.py has only a prompt and --cron).
   */
  static modes(entry: string, startMode: string, defaultCron: string | null, defaultWatch: any, full: boolean): string[] {
    const watchName = (w: any) => `${strval(w['server'])}.${strval(w['tool'])}`;
    const start = startMode === 'cron'
      ? 'a run on each tick of its schedule' + (defaultCron !== null ? ` (\`${defaultCron}\`)` : '') + ', until stopped'
      : startMode === 'watch'
        ? 'a run each time its event trigger' + (defaultWatch !== null ? ` (\`${watchName(defaultWatch)}\`)` : '')
          + ' reports something new, until stopped'
        : 'one run on the Start node\'s prompt';
    const L: string[] = [];
    if (full) {
      L.push('One mode per launch: a flag picks it; else text on the command line means one run on that text; else');
      L.push('the program runs in the mode its Start node set.');
    } else {
      L.push('One mode per launch: `--cron` runs on a schedule; else the program makes one run.');
    }
    L.push('');
    L.push('| Command | Mode |');
    L.push('|---|---|');
    L.push(`| \`python ${entry}\` | the Start node's mode: ${start} |`);
    L.push(`| \`python ${entry} "text"\` | one run on the text |`);
    if (full) L.push(`| \`python ${entry} --once ["text"]\` | exactly one run, even when the Start is scheduled or listens |`);
    L.push(`| \`python ${entry} --cron [EXPR]\` | a run on each tick of a 5-field cron schedule, until stopped`
      + (defaultCron !== null ? ` (no EXPR: \`${defaultCron}\`)` : ' (EXPR required: the Start node has no schedule)') + ' |');
    if (full) {
      L.push(`| \`python ${entry} --watch [TRIGGER]\` | a run each time an MCP tool reports something new, until stopped`
        + (defaultWatch !== null ? ` (no TRIGGER: \`${watchName(defaultWatch)}\`)`
          : ' (TRIGGER required, e.g. `\'outlook.wait_for_new {"args": {"folder": "Inbox"}}\'`)') + ' |');
    }
    L.push('');
    L.push('Text goes before `--cron` (after it, it is read as the cron expression). Ctrl-C (or SIGTERM) stops a loop');
    L.push('after the current run.' + (full ? ' `--quiet` prints only the done / failed line of each run; `--verbose` adds each' : ''));
    if (full) L.push('node\'s output.');
    L.push('');
    return L;
  }

  /**
   * Running entry as a service: a launchd agent (macOS) and a systemd unit (Linux), with the folder's own
   * environment's Python. args: the arguments after the entry file, '' for none.
   */
  static service(name: string, title: string, folder: string, entry: string, args: string, startMode: string): string[] {
    const sl = strtolower(trim(preg_replace('/[^a-z0-9]+/i', '-', name), '-'));
    const slug = sl !== '' && sl !== '0' ? sl : 'workflow';
    const tail = args === '' ? '' : ` ${args}`;
    const L: string[] = [];
    L.push('## Running as a service');
    L.push('');
    L.push(`Replace \`/path/to/${folder}\` (Windows: \`C:\\path\\to\\${folder}\`) with this folder's absolute path.`);
    if (startMode === 'prompt' && args === '') {
      L.push('This workflow\'s default is one run, and a service is restarted when it exits: add `--cron EXPR`'
        + ` (or another loop flag) after \`${entry}\` so it keeps running.`);
    }
    L.push('');
    L.push(`macOS (launchd): save as \`~/Library/LaunchAgents/ai.synergy.${slug}.plist\`, then`);
    L.push(`\`launchctl load ~/Library/LaunchAgents/ai.synergy.${slug}.plist\`.`);
    L.push('');
    L.push('```xml');
    L.push('<?xml version="1.0" encoding="UTF-8"?>');
    L.push('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">');
    L.push('<plist version="1.0">');
    L.push('<dict>');
    L.push('  <key>Label</key>');
    L.push(`  <string>ai.synergy.${slug}</string>`);
    L.push('  <key>ProgramArguments</key>');
    L.push('  <array>');
    L.push(`    <string>/path/to/${folder}/.venv/bin/python</string>`);
    L.push(`    <string>/path/to/${folder}/${entry}</string>`);
    for (const a of args === '' ? [] : args.split(' ')) L.push(`    <string>${a}</string>`);
    L.push('  </array>');
    L.push('  <key>WorkingDirectory</key>');
    L.push(`  <string>/path/to/${folder}</string>`);
    L.push('  <key>KeepAlive</key>');
    L.push('  <true/>');
    // In the folder itself: launchd creates no folder, and a fresh unzip has no runs/.
    L.push('  <key>StandardOutPath</key>');
    L.push(`  <string>/path/to/${folder}/service.log</string>`);
    L.push('  <key>StandardErrorPath</key>');
    L.push(`  <string>/path/to/${folder}/service.log</string>`);
    L.push('</dict>');
    L.push('</plist>');
    L.push('```');
    L.push('');
    L.push(`Linux (systemd): save as \`/etc/systemd/system/${slug}.service\`, then \`systemctl enable --now ${slug}\`.`);
    L.push('');
    L.push('```ini');
    L.push('[Unit]');
    L.push(`Description=${name} (${title})`);
    L.push('After=network-online.target');
    L.push('');
    L.push('[Service]');
    L.push(`ExecStart=/path/to/${folder}/.venv/bin/python /path/to/${folder}/${entry}` + tail);
    L.push(`WorkingDirectory=/path/to/${folder}`);
    L.push('Restart=always');
    L.push('');
    L.push('[Install]');
    L.push('WantedBy=multi-user.target');
    L.push('```');
    L.push('');
    L.push('Windows (Task Scheduler): create a task triggered "At startup" whose action starts the program');
    L.push(`\`C:\\path\\to\\${folder}\\.venv\\Scripts\\python.exe\` with the arguments \`${entry}` + tail
      + `\`, starting in \`C:\\path\\to\\${folder}\`.`);
    L.push('');
    return L;
  }

  /** The run server section: api.py's flags as its argparse defines them. listen: it has --listen. */
  static runServer(listen: boolean, note: string[] = []): string[] {
    const L: string[] = [];
    L.push('## Run server');
    L.push('');
    L.push('```sh');
    L.push('python api.py                # HTTP run server on http://127.0.0.1:8710/ (POST /runs, an SSE event stream per run)');
    L.push('python api.py --port 8800    # another port; --host 0.0.0.0 to serve the LAN');
    if (listen) {
      L.push('python api.py --listen       # the same, plus the Start\'s schedule / event trigger running in the background');
    }
    L.push('```');
    L.push('');
    L.push('This is the server the SynergyAI editor talks to. `WORKFLOW_API_HOST` / `WORKFLOW_API_PORT` set the');
    L.push('defaults. It has no authentication: bind it to 127.0.0.1 or a trusted LAN interface only.');
    L.push(...note);
    L.push('');
    return L;
  }
}
