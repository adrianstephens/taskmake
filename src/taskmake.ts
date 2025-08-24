import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as child_process from 'child_process';
import {Glob, patch, isWild, expandGlobs} from './glob';
import { Makefile, makeWordFunction, getEnvironmentVariables, ParseOptions } from './make/parse';

type runnableTaskDefinition = {
	process:		string;
	args?: 			string[];
	options?:		vscode.ProcessExecutionOptions;
} | {
	commandLine:	string;
	options?:		vscode.ShellExecutionOptions;
} | {
	command:		string | vscode.ShellQuotedString;
	args?:			(string | vscode.ShellQuotedString)[];
	options?:		vscode.ShellExecutionOptions;
} | {
	callback:		(resolved: vscode.TaskDefinition) => Thenable<vscode.Pseudoterminal>;
};

export type TaskMakeDefinition = vscode.TaskDefinition
& (	{
	command:	string | string[];
	args?:		string[];
} | {
	process:	string;
	args?:		string[];
} |	{
	task:		string;
} ) & {
	label:		string;
	inputs?:	string[];
	outputs?:	string[];
	ignoreErrors?:	boolean;
	options?:	{
		cwd?: string;
		env?: Record<string, string>;
	};
	dependsOn?:	string[];
}

export function isTaskMake(definition: vscode.TaskDefinition): definition is TaskMakeDefinition {
	return definition.type === 'taskmake';
}

export function taskId(task: vscode.Task) {
	return typeof task.scope === 'object' && task.scope?.name ? `${task.scope.name}.${task.name}` : task.name;
}

function pick<T, K extends keyof T>(obj: T, ...keys: K[]): Pick<T, K> {
	return Object.fromEntries(keys.map(key => [key, obj[key]])) as Pick<T, K>;
}

function getCommandLine(definition: runnableTaskDefinition) {
	if ('commandLine' in definition)
		return definition.commandLine;

	if ('process' in definition)
		return `${definition.process} ${definition.args?.join(' ')}`;

	if ('command' in definition)
		return `${definition.command} ${definition.args?.join(' ')}`;

	return 'custom';
}

function copyExecutionOptions(task: vscode.Task, custom: boolean) {
	const	definition2	= {...task.definition, type: 'taskmake2'};
	const	execution2	= task.execution;

	if (execution2 instanceof vscode.ShellExecution) {
		Object.assign(definition2, pick(execution2, 'commandLine', 'command', 'args', 'options'));

	} else if (execution2 instanceof vscode.ProcessExecution) {
		Object.assign(definition2, pick(execution2, 'process', 'args', 'options'));

	} else if (custom) {
		Object.assign(definition2, {callback: (execution2 as any).callback});
	}

	return definition2;
}


async function runTask(task: vscode.Task): Promise<number> {
	const execution = await vscode.tasks.executeTask(task);
	return new Promise<number>(resolve => {
		const disposable = vscode.tasks.onDidEndTaskProcess(e => {
			if (e.execution === execution) {
				disposable.dispose();
				resolve(e.exitCode || 0);
			}
		});
	});
}

async function runTaskDirect(definition: runnableTaskDefinition, output: (message: string) => void): Promise<number> {
	return new Promise<number>(resolve => {

		if ('callback' in definition) {
			definition.callback(definition as any as vscode.TaskDefinition).then(pseudo => {
				pseudo.onDidWrite!(data => output(data));
				pseudo.onDidClose!(exitCode => resolve(exitCode ?? 0));
				pseudo.open(undefined);
			});
			return;
		}

		const cwd		= definition.options?.cwd || vscode.workspace.workspaceFolders?.[0].uri.fsPath;
		const env		= definition.options?.env;
		const shell		= 'commandLine' in definition || 'command' in definition;
		const command
			= 'command' in definition		? (typeof definition.command ==='string' ? definition.command : definition.command.value)
			: 'commandLine' in definition	? definition.commandLine
			: definition.process;

		const args = (
			'command' in definition		? definition.args?.map(arg => (typeof arg ==='string' ? arg : arg.value))
			:  'args' in definition		? definition.args : []) ?? [];

		if (shell && process.platform === 'win32' && /[\r\n]/.test(command)) {
			const file = path.join(os.tmpdir(), `taskmake-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.cmd`);
			fs.promises.writeFile(file, command, 'utf8').then(() => {
				const child = child_process.spawn(
					'cmd.exe', ['/d', '/s', '/c', file, ...args],
					{
						cwd,
						env,
						windowsHide: true,
						stdio: ['pipe', 'pipe', 'pipe']
					}
				).on('close', code => {
					fs.promises.unlink(file).catch(() => {});
					resolve(code ?? 0);
				}).on('error', error => {
					output(`Command error: ${error.message}\r\n`);
					resolve(1);
				});

				child.stdout.on('data', data => output(data.toString().replaceAll('\n', '\r\n')));
				child.stderr.on('data', data => output(data.toString()));
			});
		} else {
			const child = child_process.spawn(
				command,
				args,
				{
					cwd,
					env,
					shell,
					windowsHide: true,
					stdio: ['pipe', 'pipe', 'pipe']
				}
			).on('close', code => 
				resolve(code ?? 0)
			).on('error', error => {
				output(`Command error: ${error.message}\r\n`);
				resolve(1);
			});

			child.stdout.on('data', data => output(data.toString().replaceAll('\n', '\r\n')));
			child.stderr.on('data', data => output(data.toString()));
		}
	});
}

function setPresentationOptions(task: vscode.Task) {
	task.presentationOptions = {
		reveal: vscode.TaskRevealKind.Always,
		echo: true,
		focus: false,
		panel: vscode.TaskPanelKind.Shared,
		showReuseMessage: false,
		clear: false,
		group: 'taskmake'
	} as vscode.TaskPresentationOptions;
	return task;
}

async function checkIfTaskNeedsRun(inputs: string[], outputs: string[]): Promise<boolean> {
	if (!outputs.length)
		return true;

//	if (!inputs.length) {
//		mtimes(outputs).then(times => Math.min(...times)),
//	}



	async function mtimes(files: string[]) {
		return Promise.all(files.map(file => fs.promises.stat(file).then(stat => stat.mtime.getTime())));
	}

	// Check if all output files exist & get latest time
	try {
		const [minOutputTime, maxInputTime] = await Promise.all([
			mtimes(outputs).then(times => Math.min(...times)),
			mtimes(inputs).then(times => Math.max(...times))
		]);
		
		return maxInputTime > minOutputTime;

	} catch (_error) {
		return true;
	}
}
/*
interface TaskRunner {
	run: (output: (message: string) => void) => Promise<number>;
}

class TaskRunnerNormal implements TaskRunner {
	constructor(public task: vscode.Task) {}
	async run(output: (message: string) => void) {
		output(`Running task: ${this.task.name}\r\n`);
		return runTask(this.task);
	}
}

class TaskRunnerDirect implements TaskRunner {
	direct: runnableTaskDefinition;
	name:	string;
	constructor(task: vscode.Task, fixer?: Patcher) {
		this.direct = copyExecutionOptions(task, true) as any as runnableTaskDefinition;
		if (fixer)
			this.direct = patch(fixer, this.direct);
		this.name	= task.name;
	}
	async run(output: (message: string) => void) {
		output(`Running task: ${this.name}\r\n`);
		return runTaskDirect(this.direct, output);
	}
}

class MakeTaskRunnerDirect implements TaskRunner {
	direct: 	runnableTaskDefinition;
	name:		string;
	needsRun:	Promise<boolean> = Promise.resolve(true);

	constructor(task: vscode.Task, public dependsOn: TaskRunner[], fixer?: Patcher) {
		const definition	= task.definition as TaskMakeDefinition;
		const cwd			= definition.options?.cwd ?? (typeof task.scope === 'object' ? task.scope?.uri.fsPath : vscode.workspace.workspaceFolders?.[0].uri.fsPath ?? '');
		
		if (definition.inputs) {
			const inputs	= fixer ? definition.inputs.map(i => fixer.patch(i))	: definition.inputs;
			const outputs	= fixer ? [path.resolve(cwd, fixer.patch('${file}'))]	: definition.outputs ?? [];
			this.needsRun	= expandGlobs(inputs, cwd).then(inputs => checkIfTaskNeedsRun(inputs, outputs));
		}

		this.direct		= {...definition, command: definition.command};
		if (fixer)
			this.direct	= patch(fixer, this.direct);
		this.name		= task.name;
	}

	async run(output: (message: string) => void) {
		const needsRun = await this.needsRun;
		if (!needsRun) {
			output(`'${this.name}' is up to date - skipping\r\n`);
			return 0;
		}

		output(`Running task: ${this.name}\r\n`);
		if (this.dependsOn.length) {
			output(`Task '${this.name}': Running dependencies...\r\n`);
			try {
				await Promise.all(this.dependsOn.map(async runner => {
					const exitCode = await runner.run(output);
					if (exitCode)
						throw exitCode;
				}));
			} catch (_exitCode) {
				output(`Dependencies failed for task '${this.name}'\r\n`);
				return 1;
			}
		}

		return runTaskDirect(this.direct, output);
	}
};
interface TaskEvent {
	readonly definition:	vscode.TaskDefinition;
	readonly status:		string;
	readonly exitCode?:		number;
}
*/

class WrappedCustomExecution implements vscode.Pseudoterminal {
	private writeEmitter = new vscode.EventEmitter<string>();
	private closeEmitter = new vscode.EventEmitter<number>();

	get onDidWrite()	{ return this.writeEmitter.event; }
	get onDidClose()	{ return this.closeEmitter.event; }

	constructor(private resolved: vscode.TaskDefinition, public name: string) {//}, private execution: vscode.ShellExecution | vscode.ProcessExecution) {
	}

	open(_initialDimensions: vscode.TerminalDimensions | undefined): void {
		const runnable = this.resolved as any as runnableTaskDefinition;
		this.writeEmitter.fire(`Task '${this.name}': Executing: ${getCommandLine(runnable)}\r\n`);
		runTaskDirect(runnable, msg => this.writeEmitter.fire(msg)).then(exitCode => {
			this.writeEmitter.fire(`Command exited with code ${exitCode}\r\n`);
			this.closeEmitter.fire(exitCode);
		});
	}

	close(): void {
	}
}

interface Tasks	{
	readonly all:		vscode.Task[],
	readonly byOutput:	Record<string, vscode.Task>,
	readonly byId:		Record<string, vscode.Task>,
	readonly wild:		{glob: Glob, task: vscode.Task}[]
}

class FilePatcher {
	matches: Record<string, string|string[]>;

	constructor(match: string, star: string) {
		const parsed_match = path.parse(match);
		this.matches = {
			'file': match,
			'fileDirname': parsed_match.dir,
			'fileDirnameBasename': path.basename(parsed_match.dir),
			'fileBasename': parsed_match.base,
			'fileBasenameNoExtension': parsed_match.name,
			'fileExtname': parsed_match.ext,
			'*': star
		};
	}

	add(name: string, value: string|string[]) {
		this.matches[name] = value;
	}

	patch(input: string) {
		return input.replace(/\${(.*?)(:\d+)?}/g, (match, cap1: string, cap2: string) => {
			const value = this.matches[cap1];
			if (!value)
				return match;
			if (cap2)
				return value[parseInt(cap2.slice(1), 10)];
			return typeof value === 'string' ? value : value.join(' ');
		});
	}
}

export class MakeTaskProvider implements vscode.TaskProvider {
//	public taskEmitter = new vscode.EventEmitter<TaskEvent>();
//	get onTask()	{ return this.taskEmitter.event; }

	providedTasks?:	Promise<vscode.Task[]>;
	asyncTasks?:	Thenable<Tasks>;
	tasks?:			Tasks;
	timeout?:		NodeJS.Timeout;
	runningTasks	= new Set<string>();
	dependentTasks: Record<string, Promise<number>> = {};

	constructor(private context: vscode.ExtensionContext) {
	}

	public async provideTasks(): Promise<vscode.Task[]> {
		return [];
		//this.providedTasks ??= this.createTasks();
		//return this.providedTasks;
	}

	private async createTasks(): Promise<vscode.Task[]> {
		const tasks: vscode.Task[] = [];
		const folders = vscode.workspace.workspaceFolders ?? [];

		for (const folder of folders) {
			const cwd = folder.uri.fsPath;
			//const candidates	= ['**/Makefile', '**/makefile', '**/GNUmakefile', '**/*.mak'];
			const candidates	= ['**/*.mak'];
			const makefiles		= await expandGlobs(candidates, cwd);
			const options: ParseOptions = {
				variables: {...getEnvironmentVariables(),
					'<':					{origin: 'automatic', value: '${inputs:1}'},
					'@': 					{origin: 'automatic', value: '${file}'},
					'?': 					{origin: 'automatic', value: '${inputs:newer}'},
					'+': 					{origin: 'automatic', value: '${inputs}'},
					'*': 					{origin: 'automatic', value: '${*}'},

					PLATFORM:				{origin: 'command line', value: 'Win32'},
					CONFIG:					{origin: 'command line', value: 'Debug' },
					EXPORTFOR:				{origin: 'command line', value: 'EXPORTFOR' },
					BINDIR:					{origin: 'command line', value: 'D:\\dev\\bin'},
					ISOCMD: 				{origin: 'command line', value: 'D:\\dev\\bin\\isocmd'},
					SOURCE:					{origin: 'command line', value: 'source'},
					ASSETS:					{origin: 'command line', value: 'D:\\dev\\shared\\assets-xracing'},
					NDEV:					{origin: 'command line', value: 'NDEV'},
					NDEV_TOOLS:				{origin: 'command line', value: 'NDEV_TOOLS'},
					NW4R_ROOT: 				{origin: 'command line', value: "NW4R_ROOT"},
					SCE_ORBIS_SDK_DIR:		{origin: 'command line', value: 'SCE_ORBIS_SDK_DIR'},
					XEDK:					{origin: 'command line', value: 'XEDK'},
					REVOLUTION_SDK_ROOT:	{origin: 'command line', value: "REVOLUTION_SDK_ROOT"},
					CWFOLDER_RVL: 			{origin: 'command line', value: "CWFOLDER_RVL"},
				},
				functions: {
					// Define your functions here
					dir:		makeWordFunction((name: string) => name === '${file}' ? '${fileDirname}'	: path.dirname(name)),
					notdir:		makeWordFunction((name: string) => name === '${file}' ? '${fileBasename}'	: path.basename(name)),
					suffix:		makeWordFunction((name: string) => name === '${file}' ? '${fileExtname}'	: path.extname(name)),
					basename:	makeWordFunction((name: string) => name === '${file}'
						? '${fileDirname}\\${fileBasenameNoExtension}'
						: path.format({...path.parse(name), base: '', ext: ''})
					),
				}
			};

			for (const m of makefiles) {
				try {
					const makefile	= await Makefile.load(m, options);

					for (const rule of makefile.rules) {
						const cleaned	= rule.recipe
							.map(i => i.replace(/^[@-]+/, '').trim())
							.filter(Boolean);

						if (cleaned.length) {
							const command	= cleaned.join(' && ');
							const label		= `${path.relative(cwd, m)}: ${
								rule.targets.length
								 ? rule.targets.map(t => path.relative(cwd, path.resolve(cwd, t))).join(' ')
								 : `rule@${rule.line}`
							}`;
							const definition: TaskMakeDefinition = {
								type:		'taskmake',
								label,
								inputs:		rule.prerequisites.map(i => i.replace('%', '${*}')),
								outputs: 	rule.targets.map(i => i.replace('%', '*')),
								command,
								options:	{ cwd: path.dirname(m) },
								ignoreErrors: rule.recipe.some(l => /^\t-/.test(l))
							};

							const preResolved = {
								label,
								taskDir: 	path.dirname(m),
								//dependsOn:	undefined
							};

							const vsTask = new vscode.Task(
								definition as any,
								folder,
								label,
								'taskmake',
								new vscode.CustomExecution(async resolved => new TaskMakeCustomExecution({...(resolved as TaskMakeDefinition), ...preResolved}, this)),
							);
							tasks.push(setPresentationOptions(vsTask));
						}
					}
//					break;
				} catch (error) {
					console.error(`Error parsing Makefile ${m}:`, error);
				}
			}
		}
		return tasks;
	}

	public resolveTask(task: vscode.Task): vscode.Task | undefined {
		const definition = task.definition;

		if (isTaskMake(definition)) {
			if (!definition.command && !definition.task) {
				console.error('Task definition must specify command or task:', definition);
				return undefined;
			}

			return this.fixDependantTask(task, definition, {label: task.name || definition.command || definition.task, dependsOn: undefined});
		}

		return undefined;
	}
	
	private fixDependantTask(task: vscode.Task, definition: TaskMakeDefinition, preResolved: any): vscode.Task {
		preResolved.taskDir = typeof task.scope === 'object' ? task.scope?.uri.fsPath : vscode.workspace.workspaceFolders?.[0].uri.fsPath;
		if (!definition.options?.cwd)
			preResolved.options = {cwd: preResolved.taskDir};

		// Create the task
		const task2 = new vscode.Task(
			definition,
			task.scope!,
			preResolved.label,
			'taskmake',
			new vscode.CustomExecution(async resolved => new TaskMakeCustomExecution({...(resolved as TaskMakeDefinition), ...preResolved}, this))
		);
		return setPresentationOptions(task2);
	}

	checkInputs(inputs: string[], cwd: string): boolean {
		const tasks	= this.getTasks();
		for (const input of inputs) {
			if (isWild(input))
				continue;

			const normalized	= path.normalize(input);
			const resolved		= path.resolve(cwd, normalized);
			if (fs.existsSync(resolved))
				continue;

			if (tasks.byOutput[normalized])
				continue;

			let found = false;
			for (const {glob, task} of tasks.wild) {
				found = glob.test(normalized) && this.checkInputs(task.definition.inputs ?? [], cwd);
				if (found)
					break;
			}
			if (!found)
				return false;
		}
		return true;
	}

	getDepends(inputs: string[], dependsOn: string[], cwd: string): Promise<number>[] {
		const tasks	= this.getTasks();

		const getTaskByName = (name: string) => tasks.all.find(t => t.name === name);

		const patchTask = (task: vscode.Task, patcher: FilePatcher) => {
			const	definition	= task.definition as TaskMakeDefinition;

			// ensure we can make all its inputs
			if (definition.inputs) {
				const inputs = patch(patcher, definition.inputs);
				if (!this.checkInputs(inputs, cwd))
					return;
				patcher.add('inputs', inputs);
			}

			if (definition.task) {
				const task2 = getTaskByName(definition.task);
				if (task2) {
					const	definition2	= {...copyExecutionOptions(task2, false), type: 'taskmake2'};

					const newTask = new vscode.Task(
						patch(patcher, definition2),
						task2.scope!,
						patcher.patch(task2.name),
						task2.source,
						task2.execution instanceof vscode.CustomExecution
							? task2.execution
							: new vscode.CustomExecution(async resolved => new WrappedCustomExecution(resolved, task2.name)),
						task2.problemMatchers
					);
					return setPresentationOptions(newTask);
				}
			} else {
				const definition2 = patch(patcher, {...definition, outputs: ['${file}']});
				return this.fixDependantTask(task, definition2, {label: `${patcher.patch(task.name)} (${definition2.outputs[0]})`});
			}
		};

		const dependencies: Promise<number>[] = dependsOn
			.map(taskName => {
				const d = this.dependentTasks[taskName];
				if (d) {
					console.log(`Skipping ${taskName} - already run`);
					return d;
				}
				const task = getTaskByName(taskName);
				if (task)
					return this.dependentTasks[taskName] = runTask(task);
				return Promise.resolve(0);
			});

		for (const input of inputs) {
			if (isWild(input))
				continue;

			const normalized	= path.normalize(input);
			const task			= tasks.byOutput[normalized];
			
			if (task) {
				const label = task.name;
				const d = this.dependentTasks[label];
			 	if (d) {
					console.log(`Skipping ${label} - already run`);
					dependencies.push(d);
				} else {
					this.dependentTasks[label] = runTask(task);
					dependencies.push(this.dependentTasks[label]);
				}

			} else {
				const resolved = path.resolve(cwd, normalized);
				let dep: vscode.Task | undefined;

				for (const {glob, task} of tasks.wild) {
					if (glob.test(normalized)) {
						dep = patchTask(task, new FilePatcher(resolved, glob.star(normalized)));
						if (dep)
							break;
					}
				}
				if (dep) {
					dependencies.push(runTask(dep));
				} else if (!fs.existsSync(resolved)) {
					console.log(`can't make ${resolved}`);
				}
			}
		}

		return dependencies;
	}
	/*
	getDependsDirect(inputs: string[], dependsOn: string[], cwd: string): TaskRunner[] {
		const tasks	= this.getTasks();

		const getTaskByName = (name: string) => tasks.all.find(t => t.name === name);

		const fixTask = (task: vscode.Task, fixer: Patcher) => {
			const definition	= task.definition as TaskMakeDefinition;

			if (definition.task) {
				const task2 = getTaskByName(definition.task);
				if (task2)
					return new TaskRunnerDirect(task, fixer);

			} else {
				return new MakeTaskRunnerDirect(task,
					this.getDependsDirect(patch(fixer, definition.inputs ?? []), definition.dependsOn ?? [], cwd),
					fixer
				);
			}
		};

		const dependencies: TaskRunner[] = dependsOn.map(taskName => getTaskByName(taskName))
			.filter(Boolean)
			.map(task => new TaskRunnerDirect(task!));


		for (const input of inputs) {
			if (isWild(input))
				continue;

			const normalized	= path.normalize(input);
			const task			= tasks.byOutput[normalized];
			
			if (task) {
				const definition = task.definition as TaskMakeDefinition;
				dependencies.push(new MakeTaskRunnerDirect(
					task,
					this.getDependsDirect(definition.inputs ?? [], definition.dependsOn ?? [], cwd)
				));

			} else {
				const resolved = path.resolve(cwd, normalized);
				let dep: TaskRunner | undefined;
				
				for (const {glob, task} of tasks.wild) {
					if (glob.test(normalized)) {
						dep = fixTask(task, new FilePatcher(resolved, glob.star(normalized)));
						if (dep)
							break;
					}
				}
				if (dep) {
					dependencies.push(dep);
				} else if (!fs.existsSync(resolved)) {
					console.log(`can't make ${resolved}`);
				}
			}
		}

		return dependencies;
	}
*/
	refresh() {
		clearTimeout(this.timeout);
		this.asyncTasks = undefined;
	}

	async getTasksAsync(refresh = false) {
		if (!this.asyncTasks || (refresh && !this.timeout)) {
			this.asyncTasks = vscode.tasks.fetchTasks().then(all => {
				this.timeout = setTimeout(()=> this.timeout = undefined, 5000);

				const byOutput:	Record<string, vscode.Task> = {};
				const wild:		{glob: Glob, task: vscode.Task}[] = [];
				const byId:		Record<string, vscode.Task> = Object.fromEntries(all.map(task => [taskId(task), task]));

				for (const task of all) {
					if (isTaskMake(task.definition) && task.definition.outputs) {
						for (const output of task.definition.outputs) {
							const normalized = path.normalize(output);
							if (isWild(normalized))
								wild.push({glob: new Glob(normalized), task});
							else
								byOutput[normalized] = task;
						}
					}
				}
				return {all, byOutput, byId, wild};
			});
		}
		return this.tasks = await this.asyncTasks;
	}

	getTasks() {
		if (!this.tasks)
			throw new Error("no tasks");
		return this.tasks;
	}

	getTaskByName(name: string) {
		return this.getTasks().all.find(t => t.name === name);
	}

	async getBuilder(input: string, cwd: string) {
		const tasks			= await this.getTasksAsync();
		const normalized	= path.normalize(input);
		const task			= tasks.byOutput[normalized];

		if (task)
			return task;

		for (const {glob, task} of tasks.wild) {
			if (glob.test(normalized)) {
				const definition	= task.definition as TaskMakeDefinition;
				if (definition.inputs) {
					// ensure we can make all its inputs
					const resolved	= path.resolve(cwd, normalized);
					const fixer		= new FilePatcher(resolved, glob.star(normalized));
					if (!this.checkInputs(patch(fixer, definition.inputs), cwd))
						continue;
				}

				return task;
			}
		}
	}

	anyRunning() {
		return this.runningTasks.size > 0;
	}
	isRunning(taskId: string) {
		if (this.runningTasks.has(taskId))
			return true;

		this.runningTasks.add(taskId);
		return false;
	}
	notRunning(taskId: string) {
		this.runningTasks.delete(taskId);
		if (this.runningTasks.size === 0) {
			for (const i in this.dependentTasks)
				delete this.dependentTasks[i];
		}
	}
}

class TaskMakeCustomExecution implements vscode.Pseudoterminal {
	private writeEmitter = new vscode.EventEmitter<string>();
	private closeEmitter = new vscode.EventEmitter<number>();

	get onDidWrite()	{ return this.writeEmitter.event; }
	get onDidClose()	{ return this.closeEmitter.event; }
	get output()		{ return (msg: string) => this.writeEmitter.fire(msg); }

	constructor(private definition: TaskMakeDefinition, private provider: MakeTaskProvider) {
	}

	open(_initialDimensions: vscode.TerminalDimensions | undefined): void {
		this.execute();
	}

	close(): void {
		// Cleanup if needed
	}

	private async execute() {
		const taskId = this.definition.label;
		console.log(`starting ${taskId} ${this.provider.anyRunning()}`);

		await this.provider.getTasksAsync(!this.provider.anyRunning());
		
		// Prevent circular dependencies by tracking running tasks
		if (this.provider.isRunning(taskId)) {
			this.writeEmitter.fire(`Circular dependency detected for task '${taskId} (skipping)'\r\n`);
			this.closeEmitter.fire(0);
			return;
		}

		try {
			//const cwd		= this.definition.options?.cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
			const taskDir	= this.definition.taskDir;

			// 1. Check if task needs to run based on timestamps

			const inputs	= await expandGlobs(this.definition.inputs ?? [], taskDir);
			const outputs	= (this.definition.outputs ?? []).map(file => path.resolve(taskDir, file));

			const needsRun	= await checkIfTaskNeedsRun(inputs, outputs);
			if (!needsRun) {
				this.output(`Task '${taskId}' is up to date - skipping\r\n`);
				this.closeEmitter.fire(0);
				return;
			}

			try {
				// 2. Run explicit and inferred dependent tasks
				const dependencies = this.provider.getDepends(this.definition.inputs ?? [], this.definition.dependsOn ?? [], taskDir);

				await Promise.all(dependencies.map(async task => {
					const exitCode = await task;
					if (exitCode)
						throw exitCode;
				}));

			} catch (exitCode) {
				this.output(`Dependencies failed for task '${taskId}'\r\n`);
				this.closeEmitter.fire(typeof exitCode === 'number' ? exitCode : 1);
				return;
			}

			// 3. Execute the main command

			this.output(`Task '${taskId}': Executing: ${this.definition.task ?? [...this.definition.command, ...this.definition.args ?? []].join(' ')}\r\n`);
			const exitCode = await this.executeCommand();
			this.output(`Command exited with code ${exitCode}\r\n`);

			this.closeEmitter.fire(this.definition.ignoreErrors ? 0 : exitCode);

		} catch (error) {
			this.output(`Error: ${error}\r\n`);
			this.closeEmitter.fire(1);
		} finally {
			this.provider.notRunning(taskId);
			console.log(`stopped: ${taskId}`);
		}
	}

	private async executeCommand(): Promise<number> {
		if (this.definition.task) {
			const task	= this.provider.getTaskByName(this.definition.task);
			if (!task) {
				this.output(`Task '${this.definition.task}' not found\r\n`);
				return 1;
			}
			return runTask(task);

		} else {
			return runTaskDirect(
				{
					process: this.definition.process,
					command: Array.isArray(this.definition.command) ? this.definition.command.join(' && ') : this.definition.command,
					args: this.definition.args,
					options: this.definition.options,
				},
				//this.definition as runnableTaskDefinition,
				this.output);

		}
	}

}
