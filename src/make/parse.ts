import * as fs from 'fs';
import * as path from 'path';
import * as glob from '../glob';
import * as child_process from 'child_process';

//Automatic variables
//--------------------------
//$@				x		The file name of the target.
//$%				x		The target member name, when the target is an archive member.
//$<				x		The name of the first prerequisite.
//$?				x		The names of all the prerequisites that are newer than the target, with spaces between them. For prerequisites which are archive members, only the named member is used
//$^,$+				x		The names of all the prerequisites, with spaces between them. For prerequisites which are archive members, only the named member is used
//$*				x		The stem with which an implicit rule matches
//$(.D),$(.F)		x		The directory part and the file-within-directory part of $..

// Built-in Vars
//--------------------------
//MAKEFILES					Makefiles to be read on every invocation of make.
//VPATH				x		Directory search path for files not found in the current directory.
//SHELL				x		The name of the system default command interpreter, usually /bin/sh. You can set SHELL in the makefile to change the shell used to run recipes. 
//MAKESHELL			x		On MS-DOS only, the name of the command interpreter that is to be used by make. This value takes precedence over the value of SHELL. 
//MAKE						The name with which make was invoked. Using this variable in recipes has special meaning. 
//MAKE_VERSION				The built-in variable ‘MAKE_VERSION’ expands to the version number of the GNU make program.
//MAKE_HOST					The built-in variable ‘MAKE_HOST’ expands to a string representing the host that GNU make was built to run on.
//MAKELEVEL					The number of levels of recursion (sub-makes).
//MAKEFLAGS					The flags given to make. You can set this in the environment or a makefile to set flags.
//GNUMAKEFLAGS				Other flags parsed by make. You can set this in the environment or a makefile to set make command-line flags. GNU make never sets this variable itself. This variable is only needed if you’d like to set GNU make-specific flags in a POSIX-compliant makefile. This variable will be seen by GNU make and ignored by other make implementations. It’s not needed if you only use GNU make; just use MAKEFLAGS directly. 
//MAKECMDGOALS				The targets given to make on the command line. Setting this variable has no effect on the operation of make.
//CURDIR			x		Set to the absolute pathname of the current working directory (after all -C options are processed, if any). Setting this variable has no effect on the operation of make.
//SUFFIXES			x		The default list of suffixes before make reads any makefiles.
//.LIBPATTERNS				Defines the naming of the libraries make searches for, and their order.

//Other Special Variables
//--------------------------
//MAKEFILE_LIST		x		Contains the name of each makefile that is parsed by make, in the order in which it was parsed
//.DEFAULT_GOAL				Sets the default goal to be used if no targets were specified on the command line
//MAKE_RESTARTS				This variable is set only if this instance of make has restarted (see How Makefiles Are Remade): it will contain the number of times this instance has restarted
//MAKE_TERMOUT	
//MAKE_TERMERR				When make starts it will check whether stdout and stderr will show their output on a terminal. If so, it will set MAKE_TERMOUT and MAKE_TERMERR, respectively, to the name of the terminal device (or true if this cannot be determined
//.RECIPEPREFIX				The first character of the value of this variable is used as the character make assumes is introducing a recipe line
//.VARIABLES		x		Expands to a list of the names of all global variables defined so far
//.FEATURES			x		Expands to a list of special features supported by this version of make
//.INCLUDE_DIRS		x		Expands to a list of directories that make searches for included makefiles
//.EXTRA_PREREQS	x		Each word in this variable is a new prerequisite which is added to targets for which it is set. These prerequisites do not appear in any of the automatic variables, allowing prerequisites to be defined which do not impact the recipe

//Features	
//--------------------------
//archives					Supports ar (archive) files using special file name syntax
//check-symlink				Supports the -L (--check-symlink-times) flag
//else-if			x		Supports 'else if' non-nested conditionals
//extra-prereqs		x		Supports the .EXTRA_PREREQS special target
//grouped-target	x		Supports grouped target syntax for explicit rules
//guile						Has GNU Guile available as an embedded extension language
//jobserver					Supports “job server” enhanced parallel builds
//jobserver-fifo			Supports “job server” enhanced parallel builds using named pipes
//load						Supports dynamically loadable objects for creating custom extensions
//notintermediate			Supports the .NOTINTERMEDIATE special target
//oneshell			x		Supports the .ONESHELL special target
//order-only		x		Supports order-only prerequisites
//output-sync				Supports the --output-sync command line option
//second-expansion			Supports secondary expansion of prerequisite lists
//shell-export				Supports exporting make variables to shell functions
//shortest-stem		x		Uses the “shortest stem” method of choosing which pattern, of multiple applicable options, will be used
//target-specific	x		Supports target-specific and pattern-specific variable assignments
//undefine			x		Supports the undefine directive

export interface ParseOptions {
	variables?:		Record<string, VariableValue>;
	functions?:		Record<string, Function>;
	nmake?:			boolean;
}

type VariableOrigin	= 'undefined'| 'default' | 'environment' | 'environment override' | 'file' | 'command line' | 'override' | 'automatic';

export interface VariableValue {
	value:		string;
	origin?: 	VariableOrigin;
	recurse?:	boolean;
	priv?:		boolean;
};
export type Variables = Map<string, VariableValue>;

export interface Rule {
	targets?:		string[];	// for grouped
	prerequisites:	string[];
	orderOnly:		string[];
	recipe:			string[];
}

export interface RuleEntry extends Rule {
	targets:		string[];
	line:			number;		// line of the rule header (1-based)
	doubleColon:	boolean;	// true if the rule is a double-colon rule
	grouped:		boolean;	// true if the rule is a grouped rule
}

export async function mapAsync<T, U>(arr: T[], fn: (arg: T) => Promise<U>): Promise<U[]> {
	return Promise.all(arr.map(fn));
}
export function toWords(text: string) {
	text = text.trim();
	return text ? text.split(/\s+/) : [];
}
export function fromWords(text: string[]) {
	return text.filter(Boolean).join(' ');
}

function escape_name(input: string): string {
	return input.replace(/[():]/g, '^$&');
}

function escape(input: string): string {
	return input
		.replaceAll('$', '$$')
		.replaceAll('\\', '\\\\')
		.replaceAll('#', '\\#');
}

function unescape(input: string): string {
	return input.replaceAll('$$', '$');
}

function applyWords(names: string, func: (word: string)=>string) {
	return fromWords(toWords(names).map(func));
}
async function applyWordsAsync(names: string, func: (word: string)=>Promise<string>) {
	return fromWords(await mapAsync(toWords(names), func));
}

function anchored(pattern: string) {
	return new RegExp('^' + pattern + '$');
}

function _wildRe(pattern: string, pct: string) {
	return pattern
		.replace(/[*?.+^${}()|[\]\\]/g, '\\$&') // Escape regex chars
		.replace('%', pct);
}

function fixPatterns(patterns: string[]) {
	return new RegExp(patterns.map(i => _wildRe(i, '.*?')).join('|'));
}

function patsubst(pattern: string, replacement: string, text: string) {
	const re = anchored(_wildRe(pattern, '(.*?)'));
	replacement = replacement.replace('%', '$1');
	return applyWords(text, word => word.replace(re, replacement));
}

export interface Expander {
	expand(input: string): Promise<string>;
	get(name: string): VariableValue | undefined;
	with(context: Record<string, VariableValue> | Map<string, VariableValue> | undefined): Expander;
	withoutPrivate(): Expander;
}

interface Function {
	(exp: Expander, ...args: any[]): string | Promise<string>;
	raw?:		boolean;
}

function raw<F extends(exp: Expander, ...args: any[]) => any>(fn: F): Function {
	return Object.assign(fn, {raw: true});
}

export function makeWordFunction(fn: (name: string) => string): Function {
	return (exp, names) => applyWords(names, fn);
}

const functions: Record<string, Function> = {
// Functions for String Substitution and Analysis
	subst:		(exp, pattern: string, replacement: string, text: string) => text.replace(new RegExp(pattern, 'g'), replacement),
	patsubst:	(exp, pattern: string, replacement: string, text: string) => patsubst(pattern, replacement, text),
	strip:		(exp, text: string) =>				fromWords(toWords(text)),
	findstring:	(exp, find: string, text: string) => text.includes(find) ? find : '',
	filter: (exp, patterns: string, text: string) => {
		const re = fixPatterns(toWords(patterns));
		return fromWords(toWords(text).filter(word => re.test(word)));
	},
	'filter-out': (exp, patterns: string, text: string) => {
		const re = fixPatterns(toWords(patterns));
		return fromWords(toWords(text).filter(word => !re.test(word)));
	},
	sort: (exp, text: string) =>				fromWords([...new Set(toWords(text))].sort()),
	word: (exp, index: string, text: string) => toWords(text)[+index - 1] || '',
	words: (exp, text: string) => 				toWords(text).length.toString(),
	wordlist: (exp, s: string, e: string, text: string) => toWords(text).slice(+s - 1, +e).join(' '),
	firstword: (exp, names: string) =>			toWords(names)[0] || '',
	lastword: (exp, names: string) =>			toWords(names).at(-1) || '',

// Functions for File Names
	dir:		makeWordFunction((name: string) => path.dirname(name)),
	notdir:		makeWordFunction((name: string) => path.basename(name)),
	suffix:		makeWordFunction((name: string) => path.extname(name)),
	basename:	makeWordFunction((name: string) => path.format({...path.parse(name), base: '', ext: ''})),
	addsuffix: (exp, suffix: string, names: string) => applyWords(names, name => name + suffix),
	addprefix: (exp, prefix: string, names: string) => applyWords(names, name => prefix + name),
	join: (exp, list1: string, list2: string) => {
		const a = toWords(list1);
		const b = toWords(list2);
		return fromWords(Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? '') + (b[i] ?? '')));
	},
	wildcard: async (exp, pattern: string) =>	{
		const cwd	= exp.get('CURDIR')!.value;
		return fromWords(await glob.expandGlobs(toWords(pattern), cwd));
	},
	realpath: (exp, names: string) => {
		const cwd		= exp.get('CURDIR')!.value;
		const realpath	= (n: string) => fs.promises.realpath(n).catch(() => n);
		return applyWordsAsync(names, async name => realpath(path.resolve(cwd, name)));
	},
	abspath: (exp, names: string) => {
		const cwd	= exp.get('CURDIR')!.value;
		return applyWords(names, name => path.resolve(cwd, name));
	},

// Functions for Conditionals
//$(if condition,then-part[,else-part])				Evaluate the condition condition; if it’s non-empty substitute the expansion of the then-part otherwise substitute the expansion of the else-part.
	if: (exp, condition: string, then: string, else_: string) => condition.trim() ? then : else_,
//$(or condition1[,condition2[,condition3…]])		Evaluate each condition conditionN one at a time; substitute the first non-empty expansion. If all expansions are empty, substitute the empty string.
	or: (exp, ...args: string[]) => args.find(arg => arg.trim()) ?? '',
//$(and condition1[,condition2[,condition3…]])		Evaluate each condition conditionN one at a time; if any expansion results in the empty string substitute the empty string. If all expansions result in a non-empty string, substitute the expansion of the last condition.
	and: (exp, ...args: string[]) => args.find(arg => !arg.trim()) ?? args.at(-1) ?? '',
//$(intcmp lhs,rhs[,lt-part[,eq-part[,gt-part]]])	Compare lhs and rhs numerically; substitute the expansion of lt-part, eq-part, or gt-part depending on whether the left-hand side is less-than, equal-to, or greater-than the right-hand side, respectively.
	intcmp: (exp, lhs: string, rhs: string, lt: string, eq: string, gt: string) => +lhs < +rhs ? lt : +lhs === +rhs ? eq : gt,

	
// Functions for Variables
//$(value var)										Evaluates to the contents of the variable var, with no expansion performed on it.
	value: (exp, v: string) => exp.get(v)?.value ?? '',
//$(origin variable)								Return a string describing how the make variable variable was defined.
	origin: (exp, v: string) => exp.get(v)?.origin ?? 'undefined',
//$(flavor variable)								Return a string describing the flavor of the make variable variable.
	flavor: (exp, v: string) => exp.get(v)?.recurse ? 'recursive' : 'simple',
//$(eval text)										Evaluate text then read the results as makefile commands. Expands to the empty string.
//	eval: async (exp, commands: string) => {
//		const m = exp.makefile;
//		await m.parse(commands);
//		return '';
//	},

// Others

//$(let var [var ...],words,text)					Evaluate text with the exp bound to the words in words.
	let: raw(async (exp, names: string, values: string, text: string) => {
		const varsList 		= toWords(await exp.expand(names));
		const valuesList	= toWords(await exp.expand(values));
		const lets: Record<string, VariableValue> = Object.fromEntries(varsList.map((name, i) => [name, {value: valuesList[i] ?? ''}]));

		const nvars = varsList.length;
		if (valuesList.length > nvars)
			lets[varsList[nvars - 1]] = {value: valuesList.slice(nvars).join(' ')};

		return exp.with(lets).expand(text);
	}),

//$(foreach var,words,text)							Evaluate text with var bound to each word in words, and concatenate the results.
	foreach: raw(async (exp, name: string, values: string, text: string) => {
		name	= await exp.expand(name);
		values	= await exp.expand(values);
		return fromWords(
			await mapAsync(toWords(values), async value => await exp.with({[name]: { value }}).expand(text))
		);
	}),

//$(call var,param,…)								Evaluate the variable var replacing any references to $(1), $(2) with the first, second, etc. param values.
	call: (exp, name: string,...args: string[]) => {
		const v	= exp.get(name);
		if (v) {
			return exp.with({ '0': v!, ...Object.fromEntries(args.map((value, i) => [(i + 1).toString(), { value }] )) }).expand(v.value);
		}
		return '';
		//throw new Error(`Unknown variable: ${name}`);
	},


//$(file op filename,text)							Expand the arguments, then open the file filename using mode op and write text to that file.
	file: async (exp, op_filename: string, text?: string) => {
		const m = /^(>>|>|<)\s*(.+)$/.exec(op_filename.trim());
		switch (m?.[1]) {
			case '>':
				await fs.promises.writeFile(m[2], text ?? '');
				return '';

			case '>>':
				await fs.promises.appendFile(m[2], text ?? '');
				return '';

			case '<': {
				let content = await fs.promises.readFile(m[2], 'utf8');
				if (content.endsWith('\n'))
					content = content.slice(0, -1);
				return content;
			}
			default:
				throw new Error(`Unknown file operation: ${op_filename}`);
		}
	},

//$(error text…)									When this function is evaluated, make generates a fatal error with the message text.
	error: (exp, message: string) => 			{ throw new Error(message); },
//$(warning text…)									When this function is evaluated, make generates a warning with the message text.
	warning: (exp, message: string) => 		{ console.warn(message); return ''; },
//$(info text…)										When this function is evaluated, make generates an informational message with the message text.
	info: (exp, message: string) => 			{ console.info(message); return ''; },
};

function nextChar(input: string, i: number) {
	const c = input[i];

	if (c === '^') {
		++i;

	} else if (c === '$' && i < input.length) {
		const n = input[i + 1];
		if (n === '$')
			++i;
		else if (n === '(' || n === '{')
			i = scanBalanced(input, i + 2, n === '(' ? ')' : '}');
	}
	return i;
}

function scanBalanced(input: string, i: number, ch: string) {
	for (; i < input.length; i++) {
		if (input[i] === ch)
			break;

		i = nextChar(input, i);
	}
	return i;
}

function scanVariable(input: string, i: number) {
	for (; i < input.length; i++) {
		const c = input[i];
		if (c === ' ' || c === ':')
			break;

		i = nextChar(input, i);
	}
	return i;
}

export class ExpanderClass implements Expander {
	private async expandOne(body: string): Promise<string> {
		const end = scanVariable(body, 0);
		const name	= await this.expand(body.slice(0, end));

		if (body[end] === ':') {
			const eq	= scanBalanced(body, end + 1, '=');
			if (eq < body.length) {
				const [pattern, replacement, text] = await Promise.all([
					this.expand(body.slice(end + 1, eq).trim()),
					this.expand(body.slice(eq + 1).trim()),
					this.expand(this.get(name)?.value ?? '')
				]);
				return pattern.includes('%')
					? patsubst(pattern, replacement, text)
					: patsubst('%' + pattern, '%' + replacement, text);
			}
		}

		if (end < body.length) {
			const fn	= this.functions[name];
			if (!fn)
				throw new Error(`Unknown function: ${name} in $(${body})`);

			const raw = fn.raw ?? false;
			const args: (string|Promise<string>)[] = [];
			for (let j = end; j < body.length; ++j) {
				const j0 = j;
				j = scanBalanced(body, j, ',');
				const arg = body.slice(j0, j).trim();
				args.push(raw ? arg : this.expand(arg));
			}

			try {
				return fn(this, ...await Promise.all(args));
			} catch (error) {
				console.log(`Error expanding $(${body}): ${error}`);
				return '';
			}
		}

		if (!this.get(body) && body.length === 2 && (body[1] === 'D' || body[1] === 'F')) {
			const base = this.get(body[0])?.value;
			if (base)
				return body[1] === 'D' ? path.dirname(base) : path.basename(base);
		}

		//if (!this.get(name))
		//	console.log(`Unknown variable: ${body}`);

		const val	= this.get(name)?.value ?? '';
		return this.get(name)?.recurse
			? this.expand(val)
			: val;
	}


	constructor(public variables: Variables, public functions: Record<string, Function>, private depth = 0) {
	}

	get(name: string): VariableValue | undefined {
		return this.variables.get(name);
	}

	async expand(input: string): Promise<string> {
		//return expandVariables(input, this.variables, this.functions);
		if (this.depth > 50) {
			console.warn(`Potential infinite recursion detected: ${input}`);
			return input;
		}

		++this.depth;
		const chunks: (string|Promise<string>)[] = [];
		for (let i = 0; i < input.length; i++) {
			const d = input.indexOf('$', i);
			if (d < 0) {
				chunks.push(input.slice(i));
				break;
			}

			const n = input[d + 1];

			if (n === '$') {
				chunks.push(input.slice(i, d + 1));
				i = d + 1;
			} else {
				chunks.push(input.slice(i, d));

				if (n === '(' || n === '{') {
					i = scanBalanced(input, d + 2, n === '(' ? ')' : '}');
					chunks.push(this.expandOne(input.slice(d + 2, i).trim()));

				} else {
					//if (!this.get(n))
					//	console.log(`Unknown variable: ${n}`);
					chunks.push(this.get(n)?.value ?? '');
					i = d + 1;
				}
			}
		}
		--this.depth;
		return (await Promise.all(chunks)).join('');
	}

	with(context: Record<string, VariableValue> | Map<string, VariableValue> | undefined): Expander {
		return context ? new ExpanderClass(
			new Map([...this.variables, ...(context instanceof Map ? context : Object.entries(context))]),
			this.functions, this.depth
		) : this;
	}

	withoutPrivate(): Expander {
		return new ExpanderClass(
			new Map([...this.variables].filter(([_, v]) => !v.priv)),
			this.functions, this.depth
		);
	}
}

interface VariableAssignment {
	name:			string;
	op?:			string;
	value?:			string;
	prefix:			string;
	define:			boolean;
}

function parseAssignment(line: string): VariableAssignment|undefined {
	// 1) Multiline define (define may optionally carry an operator)
	let m = line.match(/^(?<prefix>(?:\s*(?:override|private))*)\s*define\s+(?<name>[^:#\s]+)\s*(?:(?<op>\+|\?|!|:{0,3})=)?\s*(?<value>.*)$/);
	const define = !!m;

	// 2) Single-line assignment (must have an operator)
	m ??= line.match(/^(?<prefix>(?:\s*(?:override|private))*)\s*(?<name>[^:#\s]+?)\s*(?<op>\+|\?|!|:{0,3})=\s*(?<value>.*)$/);

	if (m)
		return {...m.groups!, define} as VariableAssignment;
}

type Conditional	= 'ifeq'|'ifneq'|'ifdef'|'ifndef';
interface ConditionalLine {
	type: Conditional;
	args: string;
}

function parseConditional(line: string): ConditionalLine|undefined {
	const m = line.match(/^(ifeq|ifneq|ifdef|ifndef)\s+(.*)$/);
	if (m)
		return {type: m[1] as Conditional, args: m[2]};
}

async function doConditional(exp: Expander, condition: ConditionalLine): Promise<boolean|undefined> {
	const equality = async (args: string) => {
		if (args.startsWith('(') && args.endsWith(')')) {
			const [a, b] = await mapAsync(args.slice(1, -1).split(','), s => exp.expand(s.trim()));
			return a === b;

		} else if ((args.startsWith('"') || args.startsWith("'")) && (args.endsWith(args[0]))) {
			const [a, s, b] = await mapAsync(args.slice(1, -1).split(args[0]), s => exp.expand(s.trim()));
			if (s === '')
				return  a === b;
		}
	};

	switch (condition.type) {
		case 'ifeq':	return equality(condition.args);
		case 'ifneq':	return await equality(condition.args) === false;
		case 'ifdef':	return !!exp.get(unescape(condition.args));
		case 'ifndef':	return !exp.get(unescape(condition.args));
	}
}

async function searchPath(target: string, paths: string[]): Promise<string|undefined> {
	if (path.isAbsolute(target))
		return fs.promises.access(target).then(() => target).catch(() => undefined);

	const promises = paths.map(i => {
		const fullpath = path.resolve(i, target);
		return fs.promises.access(fullpath).then(() => fullpath).catch(() => undefined);
	});
	for (const p of promises) {
		const result = await p;
		if (result)
			return result;
	}
}

//-----------------------------------------------------------------------------
// Makefile
//-----------------------------------------------------------------------------

const suffixes = ['out', 'a', 'ln', 'o', 'c', 'cc', 'C', 'cpp', 'p', 'f', 'F', 'm', 'r', 'y', 'l', 'ym', 'lm', 's', 'S', 'mod', 'sym', 'def', 'h', 'info', 'dvi', 'tex', 'texinfo', 'texi', 'txinfo', 'w', 'ch', 'web', 'sh', 'elc', 'el'];
const features = 'else-if extra-prereqs grouped-target oneshell order-only shortest-stem target-specific undefine';

export interface DeferredInclude {
	file:		string;
	noError:	boolean;
	lineNo:		number;
}

type PatternTable<T> = {re: RegExp, value: T}[];

export class Makefile extends ExpanderClass {
	exports:		string[]					= [];
	rules:			RuleEntry[]					= [];
	exactRules:		Record<string, Rule|Rule[]>	= {};
	patternRules:	PatternTable<Rule>			= [];

	scopes:			Record<string, Variables>	= {};
	exactScopes:	Record<string, Variables>	= {};
	patternScopes:	PatternTable<Variables>		= [];

	vpath:			Record<string, string[]>	= {};
	vpathAll:		string[]					= [];
	patternVpath:	PatternTable<string[]>		= [];
	includeDirs:	string[]					= [];

	deferredIncludes:	DeferredInclude[]		= [];

	suffixes	= suffixes;

	constructor(variables: Record<string,VariableValue>) {
		super(new Map(Object.entries(variables)), {...functions});
		const me = this;
		this.variables.set('.FEATURES', 	{ value: features });
		this.variables.set('.SUFFIXES', 	{ value: this.suffixes.map(s => '.' + s).join(' ') });
		this.variables.set('.INCLUDE_DIRS', { get value() { return fromWords(me.includeDirs); } });
		this.variables.set('.VPATH', 		{ get value() { return fromWords(me.vpathAll); } });

		this.includeDirs.push(
			this.variables.get('CURDIR')!.value
		);

		this.setFunction('shell',	(_exp, command: string) => this.shellCommand(command));
		this.setFunction('eval',	(_exp, commands: string) => this.parse(commands).then(() => ''));
	}

	setFunction(name: string, fn: Function) {
		this.functions[name] = fn;
	}

	cwd() {
		return this.variables.get('CURDIR')?.value ?? process.cwd();
	}
	shell() {
		return process.platform === 'win32'
			? (this.get('SHELL')?.value || this.get('MAKESHELL')?.value || process.env.COMSPEC || 'cmd.exe')
			: (this.get('SHELL')?.value || '/bin/sh');
	}

	async shellCommand(command: string): Promise<string> {
		const opts = {
			cwd:		this.cwd(),
			shell:		this.shell(),
			encoding:	'utf8' as const,
			windowsHide: true,
			maxBuffer:	10 * 1024 * 1024
		};
		return await new Promise<string>((resolve, reject) =>
			child_process.exec(command, opts, (error: any, stdout: string, _stderr: string) => {
				const code = typeof error?.code === 'number' ? error.code : 0;
				this.variables.set('.SHELLEXIT', { value: String(code) });
				if (error)
					return reject(error);
				resolve(stdout.replace(/\r?\n/g, ' ').trim());
			})
		);
	}

	isSuffix(name: string): boolean {
		return this.suffixes.includes(name);
	}

	async setVariable(name: string, op: string, value: string, origin: VariableOrigin, scope?: Variables, priv?: boolean) {
		const readscope = scope ? new Map([...this.variables, ...scope]) : this.variables;
		if (!scope)
			scope = this.variables;

		const old_origin = scope.get(name)?.origin;
		if (old_origin === 'command line' && origin !== 'override')
			return;
		if (old_origin === 'environment' && origin === 'override')
			origin = 'environment override';

		const exp = new ExpanderClass(readscope, this.functions);
		switch (op) {
			case ':':
			case '::':		// immediate expansion
				scope.set(name, {value: await exp.expand(value), origin, priv});
				break;

			case ':::':		// immediate-with-escape
				scope.set(name, {value: escape(await exp.expand(value)), origin, priv, recurse: true});
				break;

			case '?':		// conditional deferred
				if (!scope.has(name))
					scope.set(name, { value, origin, recurse: true });
				break;

			case '+':
				if (!scope.has(name))
					scope.set(name, { value, origin, priv, recurse: true });
				else
					scope.get(name)!.value += ' ' + (scope.get(name)!.recurse ? await exp.expand(value) : value);
				break;

			case '!':    // shell assignment
				value = await this.shellCommand(value);
				scope.set(name, { value, origin, priv, recurse: true });
				break;

			default:
				scope.set(name, { value, origin, priv, recurse: true });
				break;
		}
	}

	private async init() {
		// Process rules
		for (const r of this.rules) {
			[r.targets,  r.prerequisites, r.orderOnly] = await mapAsync([r.targets,  r.prerequisites, r.orderOnly],
				async (arr: string[]) => (await mapAsync(arr, async s => toWords(await this.expand(s)))).flat()
			);

			const r2: Rule = {
				prerequisites:	r.prerequisites,
				orderOnly: 		r.orderOnly,
				recipe:			r.recipe,
			};

			const wild = r.targets.filter(t => t.includes('%'));

			if (wild.length) {
				this.patternRules.push({re: anchored(wild.map(t => _wildRe(t, '(.*?)')).join('|')), value: r2});

			} else if (r.grouped) {
				// Record grouped explicit rules (no patterns) for coalescing
				r2.targets = r.targets;
			}

			for (const t of r.targets) {
				if (!t.includes('%')) {
					const dest = this.exactRules[t];
					if (r.doubleColon) {
						if (Array.isArray(dest))
							dest.push(r2);
						else
							this.exactRules[t] = [r2];
					} else {
						if (!dest || Array.isArray(dest)) {
							this.exactRules[t] = r2;
						} else {
							dest.prerequisites.push(...r.prerequisites);
							dest.orderOnly.push(...r.orderOnly);
							if (r2.recipe.length > 0)
								dest.recipe = r2.recipe;
						}
					}
				}
			}
		}

		// Process scopes
		for (const [key, scope] of Object.entries(this.scopes)) {
			const keys = toWords(key);
			keys.filter(t => !t.includes('%')).forEach(t => this.exactScopes[t] = scope);

			if (key.includes('%'))
				this.patternScopes.push({re: anchored(keys.filter(t => t.includes('%')).map(t => _wildRe(t, '.*?')).join('|')), value: scope});
		}

		// Process vpaths
		for (const [key, value] of Object.entries(this.vpath))
			this.patternVpath.push({re: anchored(_wildRe(key, '.*?')), value});
	}

	getRules(target: string): Rule | Rule[] {
		const prerequisites:	string[] = [];
		const orderOnly:		string[] = [];
		let bestrecipe:			Rule | undefined;
		let beststem			= target;

		const fixPercent = (list: string[], stem: string) => list.map(t => t.replaceAll('%', stem));

		for (const i of this.patternRules) {
			const m = i.re.exec(target);
			if (m) {
				const stem = m.slice(1).find(Boolean)!;
				if (i.value.recipe.length === 0) {
					prerequisites.push(...fixPercent(i.value.prerequisites, stem));
					orderOnly.push(...fixPercent(i.value.orderOnly, stem));
				} else if (stem.length < beststem.length) {
					bestrecipe	= i.value;
					beststem 	= stem;
				}
			}
		}
		if (bestrecipe) {
			bestrecipe = {
				prerequisites:	fixPercent(bestrecipe.prerequisites, beststem),
				orderOnly: 		fixPercent(bestrecipe.orderOnly, beststem),
				recipe:			bestrecipe.recipe,
			};
		}

		const exact = this.exactRules[target];
		if (exact) {
			if (Array.isArray(exact)) {
				return exact.map(r => ({
					prerequisites:	[...r.prerequisites, ...prerequisites],
					orderOnly:		[...new Set([...r.orderOnly, ...orderOnly])],
					recipe:			r.recipe,
				}));
			}
			if (exact.recipe.length === 0) {
				prerequisites.push(...exact.prerequisites);
				orderOnly.push(...exact.orderOnly);
			} else {
				bestrecipe = exact;
			}
		}

		if (bestrecipe) {
			return {
				prerequisites:	[...bestrecipe.prerequisites, ...prerequisites],
				orderOnly:		[...new Set([...bestrecipe.orderOnly, ...orderOnly])],
				recipe:			bestrecipe.recipe,
			};
		} else {
			return {
				prerequisites,
				orderOnly,
				recipe: [],
			};
		}
	}

	getScope(target: string): Variables | undefined {
		const exact = this.scopes[target];
		if (exact)
			return exact;

		let bestvalue:	Variables | undefined;
		let beststem	= target;

		for (const i of this.patternScopes) {
			const m = i.re.exec(target);
			if (m) {
				const stem = m.slice(1).find(Boolean)!;
				if (stem.length < beststem.length) {
					bestvalue	= i.value;
					beststem 	= stem;
				}
			}
		}
		return bestvalue;
	}

	async getPath(target: string) {
		if (!path.isAbsolute(target)) {
			const cwd = this.cwd();
			for (const i of this.patternVpath) {
				const m = i.re.exec(target);
				if (m) {
					const result = await searchPath(target, i.value.map(i => path.resolve(cwd, i)));
					if (result)
						return path.relative(cwd, result);
				}
			}
			const vpath = this.get('VPATH')?.value;
			if (vpath) {
				const result = await searchPath(target, toWords(vpath).map(i => path.resolve(cwd, i)));
				if (result)
					return path.relative(cwd, result);
			}
		}
		return target;
	}

	async include(files: string[], reinit: boolean): Promise<string[]> {
		const promises = files.map(async file => {
			const filepath = await searchPath(file, this.includeDirs);
			return { file, filepath, promise: filepath ? fs.promises.readFile(filepath, 'utf8') : undefined };
		});

		const failed: string[] = [];

		for (const i of promises) {
			const { file, filepath, promise } = await i;
			if (!promise) {
				failed.push(file);
			} else {
				const text = await promise;
				try {
					await this.setVariable('MAKEFILE_LIST', '+', filepath!, 'file');
					await this.parse(text);
				} catch (error: any) {
					throw new Error(`${error.message} in ${filepath}`, error.options);
				}
			}
		}
		if (reinit)
			this.init();

		return failed;
	}

	async parse(text: string) {
		const lines = text.split(/\r?\n/);
		const L		= lines.length;

		const setVariable = (args: VariableAssignment, scope?: Variables) =>
			this.setVariable(
				args.name, args.op ?? '', args.value ?? '',
				args.prefix.includes('override') ? 'override' : 'file',
				//args.prefix.includes('private') ?
				scope
		);

		function skipToEndif(i: number, allowElse: boolean): number {
			let depth = 1;
			while (i < L) {
				const line = lines[++i].trim();
				if (line === 'endif') {
					if (--depth === 0)
						break;
				} else if (line.startsWith('if')) {
					++depth;
				} else if (allowElse && line.startsWith('else')) {
					if (depth === 1)
						break;
				}
			}
			return i;
		}

		function readDefine(assign: VariableAssignment, i: number) {
			while (i < L) {
				const line = lines[++i].trim();
				if (line === 'endef')
					break;
				assign.value += line + '\n';
			}
			return i;
		}

		let ifdepth = 0;
		for (let i = 0; i < L; i++) {
			const lineNo = i + 1;

			try {
				// Recipe line: starts with TAB => belongs to previous rule
				if (lines[i].startsWith('\t') || lines[i].startsWith('    ')) {
					if (this.rules.length)
						this.rules.at(-1)!.recipe.push(lines[i].trim());
					continue;
				}

				// Logical, non-recipe line (handle backslash continuations)
				let line = '';
				while (i < L && /\\\s*$/.test(lines[i]))
					line += lines[i++].replace(/\\\s*$/, '');
				line += lines[i];

				// Matches an unescaped # preceded by an even number of backslashes
				line = line.replace(/(^|[^\\])((?:\\\\)*)#.*$/, (_m, p1, p2) => (p1 + p2)).trim();
				//line = line.replace(/[^\\](?:\\\\)*#(.*)$/, '').trim();
				if (!line)
					continue;

				// Variable assignment
				const assign = parseAssignment(line);
				if (assign) {
					if (assign.define)
						i = readDefine(assign, i);
					await setVariable(assign);
					continue;
				}

				//conditional
				let conditional = parseConditional(line);
				if (conditional) {
					ifdepth++;
					while (conditional && !await doConditional(this, conditional)) {
						i = skipToEndif(i, true);
						if (!lines[i].startsWith('else')) {
							--ifdepth;
							break;
						}
						conditional = parseConditional(lines[i].slice(4).trim());
					}
					continue;
				}

				//directives
				const directive = line.match(/^(-?\w+)\s+([^:].*)/);
				if (directive) {
					const [, command, args] = directive;
					let processed = true;

					switch (command) {
						case 'else':
							if (ifdepth == 0)
								console.log('Unexpected else without ifdef/ifeq/ifneq');
							else
								i = skipToEndif(i, false);
							break;

						case 'endif':
							if (ifdepth == 0)
								console.log('Unexpected endif without ifdef/ifeq/ifneq');
							else
								--ifdepth;
							break;

						case 'endef':
							console.log('Unexpected endef without define');
							break;

						case 'sinclude':
						case '-include':
						case 'include':
							if (args) {
								const files		= toWords(await this.expand(args));
								const noError	= command === 'sinclude'|| command === '-include';
								const failed	= await this.include(files, false);
								this.deferredIncludes.push(...failed.map(file => ({ file, noError, lineNo })));
							}
							break;

						case 'export': {
							const assign = parseAssignment(args);
							if (assign) {
								if (assign.define)
									i = readDefine(assign, i);
								await setVariable(assign);
								this.exports.push(assign.name);
							} else {
								const vars = args.split(/\s+/);
								if (vars.length) {
									this.exports.push(...vars);
								} else {
									// If no parts, export all variables
									this.exports.push('*');
								}
							}
							break;
						}

						case 'unexport':
							break;

						case 'undefine':
							this.variables.delete(args);
							break;

						case 'vpath':
							if (!args) {
								this.vpath = {};
							} else {
								const parts = toWords(args);
								if (parts.length < 2) {
									this.vpath[args] = [];
								} else {
									this.vpath[parts[0]] = parts.slice(1);
								}
							}
							break;

						default:
							processed = false;
							break;
					}
					if (processed)
						continue;
				}

				
				// Rule: targets: prerequisites [; recipe]
				const colon = scanBalanced(line, 0, ':');
				if (colon < line.length) {
					const group = line[colon - 1] === '&';
					const left	= line.slice(0, group ? colon - 1 : colon).trim();
					
					if (left) {
						const double	= line[colon + 1] === ':';
						const right		= line.slice(colon + (double ? 2 : 1));
						const targets	= toWords(left);

						// target or pattern specific variables
						const assign 	= parseAssignment(right);
						if (assign) {
							await setVariable(assign, this.scopes[left] ??= new Map<string, VariableValue>());
							continue;
						}
						const semi = right.indexOf(';');
						const prerequisites = toWords(semi >= 0 ? right.slice(0, semi) : right);

						if ('.SUFFIXES' in targets) {
							// Handle .SUFFIXES special case
							if (prerequisites.length == 0)
								this.suffixes = [];
							else
								this.suffixes.push(...prerequisites);

						} else {
							// convert (old fashioned) suffix rule
							if (targets.length === 1 && targets[0][0] === '.' && prerequisites.length === 0) {
								const suff = targets[0].split('.');
								if (suff.length < 3 && (suff.length > 1 && this.isSuffix(suff[1])) && (suff.length === 2 || this.isSuffix(suff[2]))) {
									//.c 	=>	% : %.c
									//.c.o	=> %.o : %.c
									prerequisites.push('%.' + suff[1]);
									targets[0] = suff.length === 2 ? '%' : '%.' + suff[2];
								}
							}

							const pipe = prerequisites.indexOf('|');
							this.rules.push({
								targets,
								prerequisites:	pipe >= 0 ? prerequisites.slice(0, pipe) : prerequisites,
								orderOnly: 		pipe >= 0 ? prerequisites.slice(pipe + 1) : [],
								recipe:			semi >= 0 ? [right.slice(semi + 1).trim()] : [],
								line:			lineNo,
								doubleColon:	double,
								grouped:		group,
							});
						}

						continue;
					}
				}

				line = await this.expand(line);
				if (line)
					console.log('Unrecognized line:', line);

			} catch (error: any) {
				throw new Error(`${error.message} at line ${lineNo}`, error.options);
			}
		}
	}

	defaultGoal() {
		return Object.keys(this.exactRules).find(target => !target.startsWith('.'));
	}

	static async parse(text: string, options?: ParseOptions): Promise<Makefile> {
		const m		= new Makefile(options?.variables ?? {});
		Object.entries(options?.functions ?? {}).forEach(([name, fn]) => m.setFunction(name, fn));
		await m.parse(text);
		await m.init();
		return m;
	}

	static async load(filePath: string, options?: ParseOptions): Promise<Makefile> {
		try {
			const text = await fs.promises.readFile(filePath, 'utf8');
			return await this.parse(text, { ...options,
				variables: {...options?.variables,
					CURDIR: 		{ value: path.dirname(filePath) },
					MAKEFILE_LIST:	{ value: filePath },
				}
			});
		} catch (error: any) {
			throw new Error(`${error.message} in ${filePath}`, error.options);
		}
	}
}

export function getEnvironmentVariables(): Record<string, VariableValue> {
	const env: Record<string, VariableValue> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined)
			env[escape_name(k)] = {value: v, origin: 'environment'};
	}
	return env;
}
