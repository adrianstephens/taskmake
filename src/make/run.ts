import {Makefile, Expander, Rule, mapAsync, toWords, fromWords} from './parse';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as child_process from 'child_process';


//Special Built-in Target Names
const specialTargetNames = [
	'PHONY',
	'SUFFIXES',
	'DEFAULT',
	'PRECIOUS',
	'INTERMEDIATE',
	'NOTINTERMEDIATE',
	'SECONDARY',
	'SECONDEXPANSION',
	'DELETE_ON_ERROR',
	'IGNORE',
	'LOW_RESOLUTION_TIME',
	'SILENT',
	'EXPORT_ALL_VARIABLES',
	'NOTPARALLEL',
	'ONESHELL',
	'POSIX'
];

export type ExecutionMode = 'normal' | 'dry-run' | 'question' | 'touch';

export interface ExecuteOptions {
	jobs?: number;
	mode?: ExecutionMode;
	ignoreErrors?: boolean;
	silent?: boolean;
	noSilent?: boolean;
	oneshell?: boolean;
	output?: (text: string) => void;
}

interface Lock {
	release(): void;
}

interface WaitingPromise {
	resolve(lock: Lock): void;
	reject(err?: Error): void;
}

export class Semaphore {
	private running = 0;
	private waiting: WaitingPromise[] = [];

	constructor(public max: number) {
	}

	private release() {
		this.running--;
		// If there are tasks waiting and we can run more, start the next task
		if (this.running < this.max && this.waiting.length > 0) {
			this.running++;
			// Get the next task from the queue and resolve the promise to allow it to start, provide a release function
			this.waiting.shift()!.resolve({release: this.release.bind(this)});
		}
	}

	acquire(): Promise<Lock> {
		if (this.running < this.max) {
			this.running++;
			return Promise.resolve({release: this.release.bind(this)});
		}
		return new Promise<Lock>((resolve, reject) => this.waiting.push({resolve, reject}));
	}


	// Purge all waiting tasks
	purge(reason = 'The semaphore was purged'): void {
		this.waiting.forEach(task => task.reject(new Error(reason)));
		this.running = 0;
		this.waiting = [];
	}
}

//-----------------------------------------------------------------------------
// execute
//-----------------------------------------------------------------------------

const hasMAKERef = (s: string) => /\$\((?:MAKE)\)|\$\{(?:MAKE)\}/.test(s);

interface ExecuteOptions2 extends ExecuteOptions {
	oneshell?: boolean;
}


// Execute recipe lines
async function runRecipe(recipe: string[], exp: Expander, opt: ExecuteOptions2, spawnOpts: child_process.SpawnOptions): Promise<void> {
	function echo(child: child_process.ChildProcess) {
		child.stdout?.on('data', chunk => 
			opt.output!(chunk.toString()));
		child.stderr?.on('data', chunk => opt.output!(chunk.toString()));
	}
	function close(code: number|null, ignore: boolean, resolve: (value: number) => void, reject: (reason?: Error) => void) {
		if (code && !ignore)
			reject(new Error(`Command failed with exit code ${code}`));
		else
			resolve(0);
	}

	function parseRecipeLine(line: string) {
		const m = /^([-+@]*)(.*)/.exec(line)!;
		return {
			ignore: m[1].includes('-'),
			silent: m[1].includes('@'),
			force:	m[1].includes('+') || hasMAKERef(m[2]),
			cmd:	m[2]
		};
	}

	if (opt.oneshell && recipe.length > 1) {
		const first		= parseRecipeLine(recipe[0])!;
		const cmds 		= (await mapAsync([first.cmd, ...recipe.slice(1)], async raw => (await exp.expand(raw)).trim())).filter(Boolean);
		const ignore	= opt.ignoreErrors || first.ignore;

		if (opt.noSilent || !(first.silent || opt.silent)) {
			for (const i of cmds)
				opt.output!(i + '\r\n');
		}

		const map: (cmd: string)=>string = process.platform === 'win32'
			? (ignore ? cmd => `call ${cmd}`		: cmd => `call ${cmd} || exit /b %ERRORLEVEL%`)
			: (ignore ? cmd => `(${cmd}) || true`	: cmd => `(${cmd}) || exit $?`);

		const script = cmds.map(map).join(os.EOL);

		if (opt.mode === 'normal' || first.force || recipe.some(hasMAKERef)) {
			if (process.platform === 'win32') {
				const file = path.join(os.tmpdir(), `taskmake-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.cmd`);
				await fs.promises.writeFile(file, script, 'utf8');
				await new Promise<number>((resolve, reject) => echo(
					child_process.spawn(file, [], spawnOpts)
					.on('error', err => reject(err))
					.on('close', code => {
						fs.promises.unlink(file).catch(() => {});
						close(code, ignore, resolve, reject);
					})
				));
			} else {
				await new Promise<number>((resolve, reject) => echo(
					child_process.spawn(script, [], spawnOpts)
					.on('error', err => reject(err))
					.on('close', code => close(code, ignore, resolve, reject))
				));
			}
		}
		
	} else {

		for (const i of recipe) {
			const c		= parseRecipeLine(i);
			const cmd	= (await exp.expand(c.cmd)).trim();

			if (opt.noSilent || !(c.silent || opt.silent))
				opt.output!(cmd + '\r\n');

			if (cmd && (opt.mode === 'normal' || c.force)) {
				const ignore = !opt.ignoreErrors && !c.ignore;
				await new Promise<number>((resolve, reject) => echo(
					child_process.spawn(cmd, [], spawnOpts)
					.on('error', err => reject(err))
					.on('close', code => close(code, ignore, resolve, reject))
				));
			}
		}
	}
}

function mapSet<K, V>(map: Map<K, V>, k: K, v: V): V {
	map.set(k, v);
	return v;
}

export async function execute(make: Makefile, goals: string[] = [], opt: ExecuteOptions = {}): Promise<void> {
	opt = {
		mode: 'normal' as const,
		jobs: 1,
		output: () => {},
		...opt,
	};
	const cwd = make.cwd();

	const spawnOpts = {
		cwd,
		shell:		make.shell(),
		encoding:	'utf8' as const,
		windowsHide: true,
	};

	const statCache = new Map<string, Promise<number>>();
	async function statCached(abs: string): Promise<number> {
		return statCache.get(abs) ?? mapSet(statCache, abs, fs.promises.stat(abs).then(s => s.mtimeMs).catch(() => 0));
	}
	function clearStatCache() {
		statCache.clear();
	}
    async function modTime2(p: string): Promise<number> {
		return statCached(path.resolve(cwd, p));
    }

	// Cache getPath results for this execute() pass
	const pathCache = new Map<string, Promise<string>>();
	function getPath(file: string) {
		return pathCache.get(file) ?? mapSet(pathCache, file, make.getPath(file));
	}
	function clearPathCache() {
		pathCache.clear();
	}

	const visited = new Map<string, Promise<boolean>>();
	const semaphore = new Semaphore(opt.jobs!);

	// get special targets
	const special = Object.fromEntries(specialTargetNames.map(name => [name,
		new Set((make.exactRules['.' + name] as (Rule|undefined))?.prerequisites)
	]));

	function buildTarget(target: string, parentScope: Expander): Promise<boolean> {
		const mark = visited.get(target);
		if (mark)
			return mark;

		const scope	= parentScope.with(make.getScope(target));
		const rules	= make.getRules(target);

		if (Array.isArray(rules)) {
			return mapSet(visited, target, mapAsync(rules, async r => {
				if (r.targets) {
					//grouped
					const mark = visited.get(r.targets[0]);
					if (mark)
						return mark;
					const p = buildRule(r.targets[0], r, scope);
					for (const t of r.targets)
						visited.set(t, p);
					return p;
				} else {
					return buildRule(target, r, scope);
				}
			}).then(a => a.some(Boolean)));
		}

		if (rules.targets) {
			// grouped
			const mark = visited.get(rules.targets[0]);
			if (mark)
				return mark;
			const p = buildRule(rules.targets[0], rules, scope);
			for (const t of rules.targets)
				visited.set(t, p);
			return p;
		}

		return mapSet(visited, target, buildRule(target, rules, scope));
	}

	async function buildRule(target: string, r: Rule, scope: Expander): Promise<boolean> {
		const extra	= scope.get('.EXTRA_PREREQS');
		if (extra)
			extra.priv = true;

		const scopeNoPriv	= scope.withoutPrivate();

		const prerequisites	= await mapAsync(r.prerequisites, getPath);
		const extraPrereqs	= extra ? await mapAsync(toWords(extra.value), getPath) : [];
		const orderOnly		= await mapAsync(r.orderOnly, getPath);
		const allPrereqs	= [...new Set([...prerequisites, ...extraPrereqs])];

		// process waiting prerequisites
		let i = 0;
		let wait: number;
		while ((wait = prerequisites.indexOf('.WAIT', i)) >= 0) {
			await mapAsync(prerequisites.slice(i, wait), pre => buildTarget(pre, scopeNoPriv));
			i = wait + 1;
		}

		// Recurse prereqs
		/*const rebuiltDep	= */(await mapAsync([...allPrereqs, ...orderOnly], pre => buildTarget(pre, scopeNoPriv))).some(Boolean);

		if (r.recipe.length) {
			const targetTimes	= await mapAsync(r.targets ?? [target], async t => special.PHONY.has(t) ? 0 : await modTime2(t));
			const mtime			= Math.min(...targetTimes);

			if (!mtime || (await mapAsync(allPrereqs, modTime2)).some(t => t > mtime)) {
				const oldest = targetTimes.reduce((a, b) => a === 0 || b < a ? b : a, 0);
				const older	= oldest ? await mapAsync(prerequisites, async p => await modTime2(p) > oldest ? p : '') : prerequisites;

				// Set automatic variables for make target
				const exp = scope.with({
					'@': {value: target, 						origin: 'automatic'},
					'<': {value: prerequisites[0], 				origin: 'automatic'},
					'^': {value: fromWords(prerequisites),		origin: 'automatic'},
					'+': {value: fromWords(r.prerequisites),	origin: 'automatic'},
					'|': {value: fromWords(orderOnly), 			origin: 'automatic'},
					'?': {value: fromWords(older),				origin: 'automatic'},
				});

				const lock = await semaphore.acquire();
				try {
					await runRecipe(r.recipe, exp, {...opt,
						ignoreErrors:	opt.ignoreErrors || special.IGNORE.has(target),
						silent:			opt.silent || special.SILENT.has(target),
						oneshell:		opt.oneshell || special.ONESHELL.has(target),
					}, spawnOpts);
					clearStatCache();
					clearPathCache();

				} finally {
					lock.release();
				}
				return true;
			}
		}

		return false;
	}

	const incResults = await mapAsync(make.deferredIncludes, inc => buildTarget(inc.file, make));
	if (incResults.some(Boolean))
		await make.include(make.deferredIncludes.map(i => i.file), true);

	if (goals.length === 0)
		goals.push(make.defaultGoal() ?? ''); // Default goal

	await mapAsync(goals, g => make.getPath(g).then(g => buildTarget(g, make)));
}
