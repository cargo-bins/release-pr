import * as assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import {type AddressInfo} from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';

const ACTION = path.join(import.meta.dirname, '..', 'dist', 'index.js');

// Stands in for cargo, cargo-release and cargo-workspaces, and logs every call.
// `cargo release version` writes the new version to a file, the other release
// steps do nothing except for the commit.
const CARGO = `#!/bin/sh
echo "$(basename "$0") $*" >> "$(dirname "$0")/log"
case "$*" in
	"workspaces list --json")
		echo '[{"name":"foo","version":"'"$(cat version)"'","location":"'"$PWD"'","private":false}]' ;;
	"metadata --format-version=1") echo '{"workspace_root":"'"$PWD"'"}' ;;
	"release --version") echo "cargo-release 1.1.2" ;;
	"release version "*) echo 0.2.0 > version ;;
	"release commit "*) git commit -qam release ;;
esac
`;

// The defaults in action.yml, which the runner fills in
const DEFAULTS = {
	'github-token': 'secret-token',
	'crate-release-all': 'false',
	version: 'minor',
	'pr-title':
		"release: <%= crates.length === 1 ? crates[0].name : '' %> v<%= version.actual %>",
	'pr-draft': 'false',
	'pr-modifiable': 'true',
	'pr-merge-strategy': 'squash',
	'pr-release-notes': 'false',
	'pr-meta-comment': 'true',
	'git-user-name': 'github-actions',
	'git-user-email': 'github-actions@github.com',
	'check-semver': 'false',
	'check-package': 'false',
	'branch-prefix': 'release'
};

interface Result {
	code: number;
	stdout: string;
	outputs: {[name: string]: string};
	requests: {url: string; body: unknown}[];
	calls: string[]; // of the fake cargo
	history: string[]; // of the clone, after the action
	tags: string; // in the clone, after the action
	pushed: string; // release branches on the remote, with their author
	version: string; // on the pushed branch
	dir: string;
}

// Runs the action in a shallow clone of a new repository, against a local
// server in place of the GitHub API
async function runAction(
	inputs: {[name: string]: string},
	refuseLabels = false
): Promise<Result> {
	const tmp = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), 'release-pr-'))
	);
	const [bin, origin, dir] = ['bin', 'origin', 'clone'].map(name =>
		path.join(tmp, name)
	);
	const git = (...args: string[]): string =>
		cp.execFileSync(
			'git',
			[
				'-c',
				'user.name=test',
				'-c',
				'user.email=test@localhost',
				...args
			],
			{encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore']}
		);

	fs.mkdirSync(bin);
	for (const name of ['cargo', 'cargo-release', 'cargo-workspaces'])
		fs.writeFileSync(path.join(bin, name), CARGO, {mode: 0o755});

	git('init', '-qb', 'main', origin);
	fs.writeFileSync(path.join(origin, 'version'), '0.1.0\n');
	git('-C', origin, 'add', '.');
	git('-C', origin, 'commit', '-qm', 'one');
	git('-C', origin, 'commit', '-qm', 'two', '--allow-empty');
	// Not on main, so only fetched with --tags
	git('-C', origin, 'switch', '-qc', '0.0');
	git('-C', origin, 'commit', '-qm', 'old', '--allow-empty');
	git('-C', origin, 'tag', 'v0.0.1');
	git('-C', origin, 'switch', '-q', 'main');
	git('clone', '-q', '--depth=1', `file://${origin}`, dir);

	const requests: Result['requests'] = [];
	const server = http.createServer(async (req, res) => {
		let body = '';
		for await (const chunk of req) body += chunk;
		requests.push({
			url: `${req.method} ${req.url}`,
			body: body ? JSON.parse(body) : undefined
		});
		if (refuseLabels && req.url?.endsWith('/labels')) res.statusCode = 403;
		res.setHeader('content-type', 'application/json');
		res.end(
			JSON.stringify({
				default_branch: 'main',
				url: 'https://api.github.com/repos/owner/repo/pulls/7',
				number: 7
			})
		);
	});
	await new Promise<void>(resolve =>
		server.listen(0, '127.0.0.1', () => resolve())
	);
	const {port} = server.address() as AddressInfo;

	try {
		const env = {
			PATH: `${bin}:${process.env.PATH}`,
			GITHUB_API_URL: `http://127.0.0.1:${port}`,
			GITHUB_REPOSITORY: 'owner/repo',
			...Object.fromEntries(
				Object.entries({...DEFAULTS, ...inputs}).map(([key, value]) => [
					`INPUT_${key.toUpperCase()}`,
					value
				])
			)
		};
		const {code, stdout} = await promisify(cp.execFile)(
			process.execPath,
			[ACTION],
			{cwd: dir, env}
		).then(
			({stdout}) => ({code: 0, stdout}),
			err => err as {code: number; stdout: string}
		);

		return {
			code,
			stdout,
			outputs: Object.fromEntries(
				[...stdout.matchAll(/^::set-output name=(.+?)::(.*)$/gm)].map(
					([, name, value]) => [name, value]
				)
			),
			requests,
			calls: fs.existsSync(path.join(bin, 'log'))
				? fs
						.readFileSync(path.join(bin, 'log'), 'utf-8')
						.trim()
						.split('\n')
				: [],
			history: git('-C', dir, 'log', '--format=%s').trim().split('\n'),
			tags: git('-C', dir, 'tag').trim(),
			pushed: git(
				'-C',
				origin,
				'for-each-ref',
				'--format=%(refname:short) %(authorname) %(authoremail)',
				'refs/heads/release'
			).trim(),
			version: code
				? ''
				: git('-C', origin, 'show', 'release/foo/0.2.0:version').trim(),
			dir
		};
	} finally {
		server.close();
		fs.rmSync(tmp, {recursive: true});
	}
}

test('opens a release PR', async () => {
	const result = await runAction({});
	const {code, stdout, outputs, requests, dir} = result;

	assert.equal(code, 0, stdout);
	assert.deepEqual(result.calls, [
		'cargo-workspaces --help',
		'cargo workspaces list --json',
		'cargo-release --help',
		'cargo metadata --format-version=1',
		'cargo release --version',
		'cargo release changes',
		'cargo release version minor --execute --verbose --no-confirm --allow-branch release/foo/minor',
		'cargo check',
		'cargo release replace --execute --verbose --no-confirm',
		'cargo release hook --execute --verbose --no-confirm',
		'cargo release commit --execute --verbose --no-confirm',
		'cargo-workspaces --help',
		'cargo workspaces list --json'
	]);
	assert.deepEqual(result.history, ['release', 'two', 'one']);
	assert.equal(result.tags, 'v0.0.1');
	assert.equal(
		result.pushed,
		'release/foo/0.2.0 github-actions <github-actions@github.com>'
	);
	assert.equal(result.version, '0.2.0');
	assert.deepEqual(outputs, {
		version: '0.2.0',
		'pr-branch': 'release/foo/0.2.0',
		'pr-url': 'https://github.com/owner/repo/pull/7'
	});

	assert.deepEqual(
		requests.map(({url}) => url),
		['GET /repos/owner/repo', 'POST /repos/owner/repo/pulls']
	);
	const {body, ...pr} = requests[1].body as {body: string};
	assert.deepEqual(pr, {
		title: 'release: foo v0.2.0',
		head: 'release/foo/0.2.0',
		base: 'main',
		maintainer_can_modify: true,
		draft: false
	});

	// what release-meta reads
	const meta = /<!-- (.*) -->/.exec(body);
	assert.deepEqual(JSON.parse(meta?.[1] ?? ''), {
		'release-pr': {
			v2: {
				crates: [{name: 'foo', path: dir}],
				version: {previous: '0.1.0', actual: '0.2.0', desired: 'minor'}
			}
		}
	});
	assert.match(body, /version \*\*0\.2\.0\*\* \(performing a minor bump\)\./);
	assert.match(body, /\*\*Use squash merge\.\*\*/);
	assert.doesNotMatch(body, /### Release notes/);
});

test('labels the PR', async () => {
	const {code, stdout, requests} = await runAction({'pr-label': 'release'});

	assert.equal(code, 0, stdout);
	assert.deepEqual(requests.at(-1), {
		url: 'POST /repos/owner/repo/issues/7/labels',
		body: {labels: ['release']}
	});
});

test('only warns when the label is refused', async () => {
	const {code, stdout, outputs} = await runAction(
		{'pr-label': 'release'},
		true
	);

	assert.equal(code, 0, stdout);
	assert.match(stdout, /^::warning::Could not add label release: /m);
	assert.equal(outputs['pr-url'], 'https://github.com/owner/repo/pull/7');
});

test('renders a custom template', async () => {
	const {code, stdout, requests} = await runAction({
		'base-branch': 'stable',
		'pr-template':
			'<%= crate.name %> <%= version.previous %> -> <%= version.actual %>: <%- title %>'
	});

	assert.equal(code, 0, stdout);
	assert.partialDeepStrictEqual(requests, [
		{
			url: 'POST /repos/owner/repo/pulls',
			body: {
				base: 'stable',
				body: 'foo 0.1.0 -> 0.2.0: release: foo v0.2.0'
			}
		}
	]);
});

test('commits as a bot user', async () => {
	const email = '41898282+github-actions[bot]@users.noreply.github.com';
	const {code, stdout, pushed} = await runAction({
		'git-user-name': 'github-actions[bot]',
		'git-user-email': email
	});

	assert.equal(code, 0, stdout);
	assert.equal(pushed, `release/foo/0.2.0 github-actions[bot] <${email}>`);
});

test('does not log the token', async () => {
	const {stdout} = await runAction({});

	assert.match(stdout, /::debug::inputs: /);
	assert.doesNotMatch(stdout, /secret-token/);
});

for (const [name, inputs, message] of [
	['a bad version', {version: 'huge'}, 'version must match'],
	[
		'both a crate and all crates',
		{'crate-name': 'foo', 'crate-release-all': 'true'},
		'You must either specify a crate'
	],
	[
		'two templates',
		{'pr-template': 'a', 'pr-template-file': 'b'},
		'template and templateFile are mutually exclusive'
	]
] as const) {
	test(`rejects ${name}`, async () => {
		const {code, stdout, requests} = await runAction(inputs);

		assert.equal(code, 1);
		assert.ok(stdout.includes(`::error::${message}`), stdout);
		assert.deepEqual(requests, []);
	});
}
