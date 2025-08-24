import * as fs from 'fs';
import * as path from 'path';
import * as glob from './glob';

//Directives

//immediate = deferred
//immediate ?= conditional deferred
//immediate := immediate
//immediate ::= immediate
//immediate :::= immediate-with-escape
//immediate += deferred or immediate
//immediate != immediate

//define variable
//define variable =
//define variable :=
//define variable ::=
//define variable :::=
//define variable +=
//define variable ?=
//endef
//
//undefine variable
//
//ifdef variable
//ifndef variable
//ifeq (a,b)
//ifeq "a" "b"
//ifeq 'a' 'b'
//ifneq (a,b)
//ifneq "a" "b"
//ifneq 'a' 'b'
//else
//endif
//
//include file
//-include file
//sinclude file
//
//override variable-assignment
//
//export
//export variable
//export variable-assignment
//unexport variable
//
//private variable-assignment
//
//vpath pattern path
//vpath pattern
//vpath


//Automatic variables

//$@				The file name of the target.
//$%				The target member name, when the target is an archive member.
//$<				The name of the first prerequisite.
//$?				The names of all the prerequisites that are newer than the target, with spaces between them. For prerequisites which are archive members, only the named member is used
//$^,$+				The names of all the prerequisites, with spaces between them. For prerequisites which are archive members, only the named member is used
//$*				The stem with which an implicit rule matches
//$(@D),$(@F)		The directory part and the file-within-directory part of $@.
//$(*D),$(*F)		The directory part and the file-within-directory part of $*.
//$(%D),$(%F)		The directory part and the file-within-directory part of $%.
//$(<D),$(<F)		The directory part and the file-within-directory part of $<.
//$(^D),$(^F)		The directory part and the file-within-directory part of $^.
//$(+D),$(+F)		The directory part and the file-within-directory part of $+.
//$(?D),$(?F)		The directory part and the file-within-directory part of $?.
//MAKEFILES			Makefiles to be read on every invocation of make.
//VPATH				Directory search path for files not found in the current directory.
//SHELL				The name of the system default command interpreter, usually /bin/sh. You can set SHELL in the makefile to change the shell used to run recipes. 
//MAKESHELL			On MS-DOS only, the name of the command interpreter that is to be used by make. This value takes precedence over the value of SHELL. 
//MAKE				The name with which make was invoked. Using this variable in recipes has special meaning. 
//MAKE_VERSION		The built-in variable ‘MAKE_VERSION’ expands to the version number of the GNU make program.
//MAKE_HOST			The built-in variable ‘MAKE_HOST’ expands to a string representing the host that GNU make was built to run on.
//MAKELEVEL			The number of levels of recursion (sub-makes).
//MAKEFLAGS			The flags given to make. You can set this in the environment or a makefile to set flags.
//GNUMAKEFLAGS		Other flags parsed by make. You can set this in the environment or a makefile to set make command-line flags. GNU make never sets this variable itself. This variable is only needed if you’d like to set GNU make-specific flags in a POSIX-compliant makefile. This variable will be seen by GNU make and ignored by other make implementations. It’s not needed if you only use GNU make; just use MAKEFLAGS directly. 
//MAKECMDGOALS		The targets given to make on the command line. Setting this variable has no effect on the operation of make.
//CURDIR			Set to the absolute pathname of the current working directory (after all -C options are processed, if any). Setting this variable has no effect on the operation of make.
//SUFFIXES			The default list of suffixes before make reads any makefiles.
//.LIBPATTERNS		Defines the naming of the libraries make searches for, and their order.

// Basic data structures for a Makefile

type Conditional	= 'ifeq'|'ifneq'|'ifdef'|'ifndef';
//type VariableType	= 'undefined'|'recursive'|'simple';
type VariableOrigin	= 'undefined'| 'default' | 'environment' | 'environment override' | 'file' | 'command line' | 'override' | 'automatic';

export interface VariableValue {
	value:	string;
	origin?: VariableOrigin;
	recurse?: boolean;
};
export type Variables = Record<string, VariableValue>;

export interface Rule {
	targets: 		string[];
	prerequisites:	string[];
	recipe:			string[]; // lines starting with a TAB (kept as-is)
	line:			number;	  // line of the rule header (1-based)
}

export interface IncludeDirective {
	files:			string[];
	line:			number;
	noError?:		boolean; // true if -include or sinclude, no error if file not found
}


export interface ParseOptions {
	variables?:		Variables;
	nmake?:			boolean;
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
	return input.replace('$$', '$');
}

function toWords(text: string) {
	return text.trim().split(/\s+/);
}

function anchored(pattern: string) {
	return new RegExp('^' + pattern + '$');
}

function _fixPattern(pattern: string, pct: string) {
	return pattern
		.replace(/[*?.+^${}()|[\]\\]/g, '\\$&') // Escape regex chars
		.replace('%', pct);
}

function fixPatterns(patterns: string[]) {
	return new RegExp(patterns.map(i => _fixPattern(i, '.*?')).join('|'));
}

function applyWords(names: string, func: (word: string)=>string) {
	return toWords(names).map(func).join(' ');
}

function patsubst(pattern: string, replacement: string, text: string) {
	const re = anchored(_fixPattern(pattern, '(.*?)'));
	replacement = replacement.replace('%', '$1');
	return applyWords(text, word => word.replace(re, replacement));
}

const functions : Record<string, (vars: Variables, ...args: any[])=>string|Promise<string>> = {
//$(subst from,to,text)								Replace from with to in text.
	subst: (vars, pattern: string, replacement: string, text: string) => text.replace(new RegExp(pattern, 'g'), replacement),
//$(patsubst pattern,replacement,text)				Replace words matching pattern with replacement in text.
	patsubst: (vars, pattern: string, replacement: string, text: string) => patsubst(pattern, replacement, text),
//$(strip string)									Remove excess whitespace characters from string.
	strip: (vars, text: string) => toWords(text).join(' '),
//$(findstring find,text)							Locate find in text.
	findstring: (vars, find: string, text: string) => text.includes(find) ? find : '',
//$(filter pattern…,text)							Select words in text that match one of the pattern words.
	filter: (vars, ...patterns: string[]) => {
		const re = fixPatterns(patterns.slice(0, -1));
		return toWords(patterns.at(-1)!).filter(word => re.test(word)).join(' ');
	},
//$(filter-out pattern…,text)						Select words in text that do not match any of the pattern words.
	'filter-out': (vars, ...patterns: string[]) => {
		const re = fixPatterns(patterns.slice(0, -1));
		return toWords(patterns.at(-1)!).filter(word => !re.test(word)).join(' ');
	},
//$(sort list)										Sort the words in list lexicographically, removing duplicates.
	sort: (vars, text: string) => Array.from(new Set(toWords(text))).sort().join(' '),
//$(word n,text)									Extract the nth word (one-origin) of text.
	word: (vars, index: number, text: string) => toWords(text)[index - 1] || '',
//$(words text)										Count the number of words in text.
	words: (vars, text: string) => toWords(text).length.toString(),
//$(wordlist s,e,text)								Returns the list of words in text from s to e.
	wordlist: (vars, s: number, e: number, text: string) => toWords(text).slice(s - 1, e).join(' '),
//$(firstword names…)								Extract the first word of names.
	firstword: (vars, names: string) => toWords(names)[0] || '',
//$(lastword names…)								Extract the last word of names.
	lastword: (vars, names: string) => toWords(names).at(-1) || '',

	//filename functions
//$(dir names…)										Extract the directory part of each file name.
	dir: (vars, names: string) => applyWords(names, path.dirname),
//$(notdir names…)									Extract the non-directory part of each file name.
	notdir: (vars, names: string) => applyWords(names, path.basename),
//$(suffix names…)									Extract the suffix (the last ‘.’ and following characters) of each file name.
	suffix: (vars, names: string) => applyWords(names, path.extname),
//$(basename names…)								Extract the base name (name without suffix) of each file name.
	basename: (vars, names: string) => applyWords(names, name => path.parse(name).name),
//$(addsuffix suffix,names…)						Append suffix to each word in names.
	addsuffix: (vars, suffix: string, names: string) => applyWords(names, name => name + suffix),
//$(addprefix prefix,names…)						Prepend prefix to each word in names.
	addprefix: (vars, prefix: string, names: string) => applyWords(names, name => prefix + name),
//$(join list1,list2)								Join two parallel lists of words.
	join: (vars, separator: string, names1: string, names2: string) => {
		const list1 = toWords(names1);
		const list2 = toWords(names2);
		return list1.map((a, i) => [a, list2[i]].join(separator)).join(' ');
	},
//$(wildcard pattern…)								Find file names matching a shell file name pattern (not a ‘%’ pattern).
	wildcard: async (vars, pattern: string) => (await glob.expandGlobs([pattern], process.cwd())).join(' '),
//$(realpath names…)								For each file name in names, expand to an absolute name that does not contain any ., .., nor symlinks.
	realpath: (vars, names: string) => applyWords(names, path.resolve),
//$(abspath names…)									For each file name in names, expand to an absolute name that does not contain any . or .. components, but preserves symlinks.
	abspath: (vars, names: string) => applyWords(names, path.resolve),

//Conditionals

//$(if condition,then-part[,else-part])				Evaluate the condition condition; if it’s non-empty substitute the expansion of the then-part otherwise substitute the expansion of the else-part.
	if: (vars, condition: string, then: string, else_: string) => condition.trim() ? then : else_,
//$(or condition1[,condition2[,condition3…]])		Evaluate each condition conditionN one at a time; substitute the first non-empty expansion. If all expansions are empty, substitute the empty string.
	or: (vars, ...args: string[]) => args.find(arg => arg.trim()) ?? '',
//$(and condition1[,condition2[,condition3…]])		Evaluate each condition conditionN one at a time; if any expansion results in the empty string substitute the empty string. If all expansions result in a non-empty string, substitute the expansion of the last condition.
	and: (vars, ...args: string[]) => args.find(arg => !arg.trim()) ?? args.at(-1) ?? '',
//$(intcmp lhs,rhs[,lt-part[,eq-part[,gt-part]]])	Compare lhs and rhs numerically; substitute the expansion of lt-part, eq-part, or gt-part depending on whether the left-hand side is less-than, equal-to, or greater-than the right-hand side, respectively.
	intcmp: (vars, lhs: number, rhs: number, lt: string, eq: string, gt: string) => lhs < rhs ? lt : lhs === rhs ? eq : gt,

//$(let var [var ...],words,text)					Evaluate text with the vars bound to the words in words.
	let: (vars, names: string, values: string, text: string) => {
		const varsList 		= toWords(names);
		const valuesList	= toWords(values);
		const map = Object.fromEntries(varsList.map((name, i) => [name, valuesList[i]]));
		if (valuesList.length > varsList.length)
			map[valuesList.at(-1)!] = valuesList.slice(varsList.length).join(' ');
		for (const [name, value] of Object.entries(map))
			text = text.replace(new RegExp(`\\$\\(${name}\\)`, 'g'), value);
		return text;
	},

//$(foreach var,words,text)							Evaluate text with var bound to each word in words, and concatenate the results.
	foreach: (vars, name: string, values: string, text: string) => {
		const re = new RegExp(`\\$\\(${name}\\)`, 'g');
		return applyWords(values, value => text.replace(re, value));
	},

	//TBD
//$(call var,param,…)								Evaluate the variable var replacing any references to $(1), $(2) with the first, second, etc. param values.
	call: (vars, name: string,...args: string[]) => {
		const vars2 = {
			'0': vars[name],
			...Object.fromEntries(args.map((value, i) => [(i + 1).toString(), { value }] )),
			...vars,
		};
		return expandVariables(vars[name]?.value ?? '', vars2);
	},
//$(value var)										Evaluates to the contents of the variable var, with no expansion performed on it.
	value: (vars, v: string) => vars[v]?.value ?? '',
//$(origin variable)								Return a string describing how the make variable variable was defined.
	origin: (vars, v: string) => vars[v]?.origin ?? 'undefined',
//$(flavor variable)								Return a string describing the flavor of the make variable variable.
	flavor: (vars, v: string) => vars[v] ? (vars[v].recurse ? 'recursive' : 'simple') : 'undefined',
//$(file op filename,text)							Expand the arguments, then open the file filename using mode op and write text to that file.
//$(eval text)										Evaluate text then read the results as makefile commands. Expands to the empty string.

//$(error text…)									When this function is evaluated, make generates a fatal error with the message text.
//$(warning text…)									When this function is evaluated, make generates a warning with the message text.
//$(info text…)										When this function is evaluated, make generates an informational message with the message text.

//$(shell command)									Execute a shell command and return its output.
};

function scanBalanced(input: string, i: number, ch: string) {
	while (i < input.length) {
		const c = input[i];
		if (c === ch)
			break;
		if (c === '$' && i < input.length && (input[i + 1] === '(' || input[i + 1] === '{'))
			i = scanBalanced(input, i + 2, input[i + 1] === '(' ? ')' : '}');
		i++;
	}
	return i;
}

function expandOne(body: string, vars: Record<string, VariableValue>, depth: number): string {
	const colon	= scanBalanced(body, 0, ':');
	if (colon < body.length) {
		const name	= body.slice(0, colon).trim();
		const eq	= scanBalanced(body, colon + 1, '=');
		if (eq < body.length) {
			const pattern		= body.slice(colon + 1, eq).trim();
			const replacement	= body.slice(eq + 1).trim();
			return patsubst(
				expandVariables(pattern, vars, depth),
				expandVariables(replacement, vars, depth),
				expandVariables(vars[name]?.value ?? '', vars, depth)
			);
		}
	}

	const whitespace = scanBalanced(body, 0, ' ');
	if (whitespace < body.length) {
		const name	= body.slice(0, whitespace).trim();
		const fn	= functions[name];
		if (!fn)
			throw new Error(`Unknown function: ${name} in $(${body})`);

		const args: string[] = [];
		for (let j = whitespace; j < body.length; ++j) {
			const j0 = j;
			j = scanBalanced(body, j, ',');
			args.push(expandVariables(body.slice(j0, j).trim(), vars, depth));
		}

		const res = fn(vars, ...args);
		if (typeof res !== 'string')
			throw new Error(`Cannot use async function ${name} in synchronous expansion`);
		return res;
	}

	if (!vars[body] && body.length === 2 && (body[1] === 'D' || body[1] === 'F')) {
		const base = vars[body[0]]?.value;
		if (base)
			return body[1] === 'D' ? path.dirname(base) : path.basename(base);
	}
	const val = vars[body]?.value ?? '';
	return vars[body]?.recurse
		? expandVariables(val, vars, depth)
		: val;
}


export function expandVariables(input: string, vars: Record<string, VariableValue>, depth = 0): string {
	if (depth > 50)
		return input;

	let out = '';
	for (let i = 0; i < input.length; i++) {
		const d = input.indexOf('$', i);
		if (d < 0)
			return out + input.slice(i);

		out += input.slice(i, d);
		i = d + 1;
		const n = input[i];
		
		if (n === '$') {
			out += '$';

		} else if (n === '(' || n === '{') {
			i = scanBalanced(input, i + 1, n === '(' ? ')' : '}');
			out += expandOne(input.slice(d + 2, i).trim(), vars, depth + 1);

		} else {
			out += vars[n]?.value ?? '';
		}
	}
	return out;
}

async function expandOneAsync(body: string, vars: Record<string, VariableValue>, depth: number): Promise<string> {
	const colon	= scanBalanced(body, 0, ':');
	if (colon < body.length) {
		const name	= body.slice(0, colon).trim();
		const eq	= scanBalanced(body, colon + 1, '=');
		if (eq < body.length) {
			const pattern		= body.slice(colon + 1, eq).trim();
			const replacement	= body.slice(eq + 1).trim();
			return patsubst(
				await expandVariablesAsync(pattern, vars, depth),
				await expandVariablesAsync(replacement, vars, depth),
				await expandVariablesAsync(vars[name]?.value ?? '', vars, depth)
			);
		}
	}

	const whitespace = scanBalanced(body, 0, ' ');
	if (whitespace < body.length) {
		const name	= body.slice(0, whitespace).trim();
		const fn	= functions[name];
		if (!fn)
			throw new Error(`Unknown function: ${name} in $(${body})`);

		const args: Promise<string>[] = [];
		for (let j = whitespace; j < body.length; ) {
			const j0 = j;
			j = scanBalanced(body, j, ',');
			args.push(expandVariablesAsync(body.slice(j0, j).trim(), vars, depth));
		}

		return await fn(vars, ...await Promise.all(args));
	}

	if (!vars[body] && body.length === 2 && (body[1] === 'D' || body[1] === 'F')) {
		const base = vars[body[0]]?.value;
		if (base)
			return body[1] === 'D' ? path.dirname(base) : path.basename(base);
	}
	const val = vars[body]?.value ?? '';
	return vars[body]?.recurse
		? await expandVariablesAsync(val, vars, depth)
		: val;
}

export async function expandVariablesAsync(input: string, vars: Record<string, VariableValue>, depth = 0): Promise<string> {
	if (depth > 50)
		return input;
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
				chunks.push(expandOneAsync(input.slice(d + 2, i).trim(), vars, depth + 1));

			} else {
				chunks.push(vars[n]?.value ?? '');
				i = d + 1;
			}
		}
	}
	return Promise.all(chunks).then(results => results.join(''));
}

interface VariableAssignment {
	name:			string;
	op:				string;
	value:			string;
}

function readAssignment(line: string): VariableAssignment|undefined {
	const match = line.match(/^([^:#\s]+?)\s*(:{0,3}|[+?!])=\s*(.*)$/);
	if (match)
		return {name: match[1], op: match[2], value: match[3]};
}

function doAssignment(assign: VariableAssignment, vars: Variables) {
	const { name, op, value } = assign;
	switch (op) {
		case ':':
		case '::':		// immediate expansion
			vars[name] = {value: expandVariables(value, vars), origin: 'default'};
			break;

		case ':::':		// immediate-with-escape
			vars[name] = {value: escape(expandVariables(value, vars)), origin: 'default', recurse: true};
			break;

		case '?':		// conditional deferred
			if (!(name in vars))
				vars[name] = { value, origin: 'default', recurse: true };
			break;

		case '+': {
			if (!(name in vars))
				vars[name] = { value, origin: 'default', recurse: true };
			else
				vars[name].value += ' ' + expandVariables(value, vars);
			break;
		}
		// case '!':    // '!=' (shell assignment) if you choose to support it later
		default:
			vars[name] = { value, origin: 'default', recurse: true };
			break;
	}
}

function doConditional(condition: Conditional, args: string, vars: Variables): boolean|undefined {
	function equality() {
		if (args.startsWith('(') && args.endsWith(')')) {
			const [a, b] = args.slice(1, -1).split(',').map(s => expandVariables(s.trim(), vars));
			return a === b;

		} else if ((args.startsWith('"') || args.startsWith("'")) && (args.endsWith(args[0]))) {
			const split = args.slice(1, -1).split(args[0]).map(s => expandVariables(s.trim(), vars));
			const [a, s, b] = split;
			if (s === '')
				return  a === b;
		}
	}
	function defined() {
		return !!vars[unescape(args)];
	}

	switch (condition) {
		case 'ifeq':	return equality();
		case 'ifneq':	return equality() === false;
		case 'ifdef':	return defined();
		case 'ifndef':	return !defined();
	}
}


export class Makefile {
	exports:		string[]	= [];
	rules:			Rule[]		= [];
	includes:		IncludeDirective[]	= [];

	constructor(public variables: Variables) {
	}

	static parse(text: string, options?: ParseOptions): Makefile {
		const m		= new Makefile(options?.variables ?? {});

		// First pass: break into logical lines for non-recipe content.
		const lines = text.split(/\r?\n/);
		const L		= lines.length;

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

			// Recipe line: starts with TAB => belongs to previous rule
			if (lines[i].startsWith('\t') || lines[i].startsWith('	')) {
				if (m.rules.length)
					m.rules.at(-1)!.recipe.push(lines[i].trim());
				continue;
			}

			// Logical, non-recipe line (handle backslash continuations)
			let line = '';
			while (i < L && /\\\s*$/.test(lines[i]))
				line += lines[i++].replace(/\\\s*$/, '');
			line += lines[i];

			// Matches an unescaped # preceded by an even number of backslashes
			line = line.replace(/(^|[^\\])((?:\\\\)*)#.*$/, (_m, p1, p2) => (p1 + p2).trim());
			if (!line)
				continue;

			// Variable assignment
			const assign = readAssignment(line);
			if (assign) {
				doAssignment(assign, m.variables);
				continue;
			}

			//directives
			const directive = line.match(/^(-)?(\w+)\b\s*(.*)/);
			if (directive) {
				const [, noError, command, args] = directive;
				let processed = true;

				switch (command) {
					case 'ifeq':
					case 'ifneq':
					case 'ifdef':
					case 'ifndef': {
						ifdepth++;
						for (let [command1, args1] = [command, args]; !doConditional(command1, args1, m.variables); ) {
							i = skipToEndif(i, true);
							const elseMatch = lines[i].match(/^else\b\s*(\w+\b)?\s*(.*)/);
							if (!elseMatch) {
								--ifdepth;
								break;
							}
							if (!elseMatch[1])
								break;
							[, command1 as string, args1] = elseMatch;
						}
						break;
					}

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

					case 'include':
						if (args)
							m.includes.push({files: expandVariables(args, m.variables).split(/\s+/), line: lineNo, noError: !!noError});
						break;

					case 'export':
						if (args.startsWith('define ')) {
							const assign = readAssignment(args.slice(7).trim());
							if (assign) {
								i = readDefine(assign, i);
								doAssignment(assign, m.variables);
								m.exports.push(assign.name);
							}
						} else {
							const assign = readAssignment(args);
							if (assign) {
								doAssignment(assign, m.variables);
								m.exports.push(assign.name);
							} else {
								const vars = args.split(/\s+/);
								if (vars.length) {
									m.exports.push(...vars);
								} else {
									// If no parts, export all variables
									m.exports.push('*');
								}
							}
						}
						break;

					case 'unexport':
						break;

					case 'define': {
						const assign = readAssignment(args);
						if (assign) {
							i = readDefine(assign, i);
							doAssignment(assign, m.variables);
						}
						break;
					}

					case 'endef':
						console.log('Unexpected endef without define');
						break;

					case 'undefine':
						delete m.variables[args];
						break;

					case 'override': {
						if (args.startsWith('define ')) {
							const assign = readAssignment(args.slice(7).trim());
							if (assign) {
								i = readDefine(assign, i);
								doAssignment(assign, m.variables);
							}
						} else {
							const assign = readAssignment(args);
							if (assign)
								doAssignment(assign, m.variables);
						}
						break;
					}

					case 'private':
						break;

					case 'vpath':
						break;

					default:
						processed = false;
						break;
				}
				if (processed)
					continue;
			}

			
			// Rule: targets: prerequisites [; recipe]
			const colon = line.indexOf(':');
			if (colon > 0) {
				const left	= line.slice(0, colon).trim();
				const right	= line.slice(colon + 1);
				if (left) {
					const semi = right.indexOf(';');
					let prereq = right;
					let inlineCmd: string|undefined;
					if (semi >= 0) {
						prereq		= right.slice(0, semi);
						inlineCmd	= right.slice(semi + 1).trim();
					}

					const targets		= left.split(/\s+/).filter(Boolean);
					const prerequisites	= prereq.split(/\s+/).filter(Boolean);
					const rule: Rule	= {targets, prerequisites, recipe: [], line: lineNo};
					if (inlineCmd)
						rule.recipe.push('\t' + inlineCmd);
					m.rules.push(rule);
					continue;
				}
			}
			console.log('Unrecognized line:', line);
		}

		// Finalize deferred (=) variable expansion now that all assignments exist
		//for (const [_k, v] of Object.entries(vars)) {
		//	if (!v.simple)
		//		v.value = expandVariables(v.value, vars);
		//}

		// Expand variables in rule prerequisites and inline recipes (not recipe lines starting with TAB)
		const expandList = (arr: string[]) => arr.map(s => expandVariables(s, m.variables));
		for (const r of m.rules) {
			r.targets		= expandList(r.targets);
			r.prerequisites	= expandList(r.prerequisites);
			// Keep recipe lines as-is except expand inline command we prefixed with TAB
			r.recipe		= r.recipe.map(i => (i.startsWith('\t') ? expandVariables(i.slice(1), m.variables) : i));
		}

		return m;
	}
}

export function parseMakefileFile(filePath: string, options?: ParseOptions): Makefile {
	const text = fs.readFileSync(filePath, 'utf8');
	return Makefile.parse(text, options);
}

export function getEnvironmentVariables(): Variables {
	const env: Variables = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined)
			env[escape_name(k)] = {value: v, origin: 'environment'};
	}
	return env;
}
