import * as vscode from 'vscode';
import { MakeTaskProvider } from './taskmake';

let taskProvider: MakeTaskProvider;

export function activate(context: vscode.ExtensionContext): void {
	taskProvider = new MakeTaskProvider(context);
	context.subscriptions.push(
		vscode.tasks.registerTaskProvider('taskmake', taskProvider)
	);
}

export function deactivate(): void {}
