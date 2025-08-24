import * as vscode from 'vscode';
import { MakeTaskProvider, TaskMakeDefinition } from './taskmake';
import { Makefile, getEnvironmentVariables } from './make/parse';
import { execute } from './make/run';

import type {exports as taskviewerExports, CustomItem} from '../../tasklist/out/extension';

let taskProvider: MakeTaskProvider;


function TaskItemBefore(exp: taskviewerExports, name: string, _workspace?: vscode.WorkspaceFolder): CustomItem {
	return {
		title:		name,
		icon:		new vscode.ThemeIcon(exp.getIconName('before')),
	};
}

async function TaskItemInput(exp: taskviewerExports, name: string, workspace?: vscode.WorkspaceFolder): Promise<CustomItem> {
	const task = await taskProvider.getBuilder(name, workspace?.uri.fsPath ?? '');

	return {
		title:		task ? `${name} (${task.name})` : name,
		icon:		new vscode.ThemeIcon(exp.getIconName('input'), new vscode.ThemeColor(exp.getColor('input'))),
		async run()	{
			//const output = (message: string) => console.log(message);
			await Promise.all(taskProvider.getDepends([name], [], workspace?.uri.fsPath ?? ''));
		},
		edit()		{
			if (task)
				exp.editConfig(workspace, task.name, 'tasks', 'label');
		}

	};
}

function TaskItemOutput(exp: taskviewerExports, name: string, _workspace?: vscode.WorkspaceFolder): CustomItem {
	return {
		title:		name,
		icon:		new vscode.ThemeIcon(exp.getIconName('output'), new vscode.ThemeColor(exp.getColor('output'))),
	};
}

class PtyTerminal {
	writeEmitter = new vscode.EventEmitter<string>();
	term: vscode.Terminal;

	constructor(title: string) {
		const pty: vscode.Pseudoterminal = {
			onDidWrite: this.writeEmitter.event,
			open: () => {
			},
			close: () => {
				this.term.dispose();
			}
		};
		this.term = vscode.window.createTerminal({ name: title, pty });
		this.term.show(true);
	}

	write(text: string) {
		this.writeEmitter.fire(text);
	}
}

export function activate(context: vscode.ExtensionContext) {
	Makefile.load(context.asAbsolutePath('test/test.mak'), getEnvironmentVariables()).then(async make => {
		const term = new PtyTerminal('TaskMake');
		const output = (text:string) => term.write(text);
		await execute(make, ['clean'], {jobs: 16, output});
		const start = Date.now();
		await execute(make, [], {jobs: 16, output});
		console.log('Makefile executed in', (Date.now() - start) / 1000, 's');
		console.log('Makefile executed');
	}).catch(err => {
		console.error('Error executing Makefile:', err);
	});

/*
	Makefile.load('D:\\dev\\shared\\isocmd\\isocmd.mak', {
		variables: {...getEnvironmentVariables(),
			PLATFORM:				{origin: 'command line', value: 'Win32'},
			CONFIG:					{origin: 'command line', value: 'Debug' },
			EXPORTFOR:				{origin: 'command line', value: 'EXPORTFOR' },
			BINDIR:					{origin: 'command line', value: 'D:\\dev\\shared\\bin'},
			ISOCMD: 				{origin: 'command line', value: 'D:\\dev\\shared\\bin\\isocmd_x64'},
			SCE_ORBIS_SDK_DIR:		{origin: 'command line', value: 'SCE_ORBIS_SDK_DIR'},
			XEDK:					{origin: 'command line', value: 'XEDK'},
		}
	}).then(async make => {
		await execute(make, ['clean'], {jobs: 16});
		const start = Date.now();
		await execute(make, ['build'], {jobs: 16});
		console.log('Makefile executed in', (Date.now() - start) / 1000, 's');
		console.log('Makefile executed');
	}).catch(err => {
		console.error('Error executing Makefile:', err);
	});
*/
	const taskview =  vscode.extensions.getExtension('isopodlabs.taskviewer');
	if (taskview) {
		taskview.activate().then(() => {
			const exp = taskview.exports as taskviewerExports;
			exp.registerType('taskmake', {
				makeItem(_task: vscode.Task|undefined, def: TaskMakeDefinition, workspace?: vscode.WorkspaceFolder) {
					const hasChildren = !!def.dependsOn || (def.inputs?.length || 0) > 0 || (def.outputs?.length || 0) > 0;
					return {
						title:		def.label,
						icon:		new vscode.ThemeIcon('terminal-ubuntu'),
						children:	hasChildren ? async () => {
							const children: CustomItem[] = [];
							if (def.dependsOn) {
								if (Array.isArray(def.dependsOn))
									children.push(...def.dependsOn.map(name => TaskItemBefore(exp, name, workspace)));
								else
									children.push(TaskItemBefore(exp, def.dependsOn, workspace));
							}
							if (def.inputs)
								children.push(...await Promise.all(def.inputs.map(input => TaskItemInput(exp, input, workspace))));
							if (def.outputs)
								children.push(...def.outputs.map(output => TaskItemOutput(exp, output, workspace)));
							return children;
						} : undefined
						//tooltip?:	vscode.MarkdownString;
						//run?():		void;
						//edit?():		void;
						//children?(): CustomItem[];

					};
				}
			});
		});
	}

	taskProvider = new MakeTaskProvider(context);
	context.subscriptions.push(
		vscode.tasks.registerTaskProvider('taskmake', taskProvider)
	);
	return {
		taskProvider
	};
}

//export function deactivate(): void {}
export type exports = ReturnType<typeof activate>;
