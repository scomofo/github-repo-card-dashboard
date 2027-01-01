import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  buildPromptContext,
  executeDashboardCommand,
  parseFallbackCommand,
  sanitizeModelCommand
} from '../src/githubCommands.mjs';

const repos = [
  {
    fullName: 'scomofo/api-service',
    owner: 'scomofo',
    name: 'api-service',
    url: 'https://github.com/scomofo/api-service',
    description: 'Backend service',
    openIssues: 2,
    openPrs: 1,
    workflow: { status: 'failure', text: 'Actions failure' },
    pushedAt: new Date().toISOString(),
    language: 'TypeScript'
  },
  {
    fullName: 'scomofo/docs',
    owner: 'scomofo',
    name: 'docs',
    url: 'https://github.com/scomofo/docs',
    description: 'Project docs',
    openIssues: 0,
    openPrs: 0,
    workflow: { status: 'success', text: 'Actions passing' },
    pushedAt: '2024-01-01T00:00:00Z',
    language: 'HTML'
  }
];

test('sanitizeModelCommand only allows known read-only commands', () => {
  assert.deepEqual(
    sanitizeModelCommand({ action: 'list_pull_requests', repo: 'scomofo/api-service' }),
    { action: 'list_pull_requests', repo: 'scomofo/api-service' }
  );

  assert.deepEqual(
    sanitizeModelCommand({ action: 'merge_pull_request', repo: 'scomofo/api-service' }),
    { action: 'help' }
  );
});

test('parseFallbackCommand maps simple phrases to safe commands', () => {
  assert.deepEqual(parseFallbackCommand('show failing repos'), { action: 'list_failing_repos' });
  assert.deepEqual(parseFallbackCommand('what prs are open?'), { action: 'list_pull_requests' });
  assert.deepEqual(parseFallbackCommand('summarize api-service'), { action: 'summarize_repo', repo: 'api-service' });
});

test('fallback chat lists open items without treating their names as repository hints', () => {
  for (const message of ['show open issues', 'open issues']) {
    assert.deepEqual(parseFallbackCommand(message), { action: 'list_issues' }, message);
  }
  for (const message of ['show open PRs', 'show open pull requests', 'open PRs', 'please show open pull requests']) {
    assert.deepEqual(parseFallbackCommand(message), { action: 'list_pull_requests' }, message);
  }
});

test('fallback chat respects explicit repository scopes for open items', () => {
  const cases = [
    ['show open issues for scomofo/api-service', 'list_issues', 'scomofo/api-service'],
    ['show open PRs in api-service', 'list_pull_requests', 'api-service'],
    ['open pull requests for scomofo/api-service', 'list_pull_requests', 'scomofo/api-service'],
    ['show open issues for issues', 'list_issues', 'issues'],
    ['show open PRs in prs', 'list_pull_requests', 'prs']
  ];
  for (const [message, action, repo] of cases) {
    assert.deepEqual(parseFallbackCommand(message), { action, repo }, message);
  }
});

test('fallback chat still opens and summarizes named repositories', () => {
  assert.deepEqual(parseFallbackCommand('open api-service'), { action: 'open_repo', repo: 'api-service' });
  assert.deepEqual(parseFallbackCommand('please open scomofo/api-service'), { action: 'open_repo', repo: 'scomofo/api-service' });
  assert.deepEqual(parseFallbackCommand('summary of scomofo/api-service'), { action: 'summarize_repo', repo: 'scomofo/api-service' });
  assert.deepEqual(parseFallbackCommand('tell me about api-service'), { action: 'summarize_repo', repo: 'api-service' });
});

test('every built-in chat suggestion parses without an unintended repository scope', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const suggestions = html.match(/<div class="chat-suggestions"[^>]*>([\s\S]*?)<\/div>/)?.[1];
  assert.ok(suggestions, 'chat suggestions are present in the dashboard');
  const expected = new Map([
    ['overview', 'dashboard_overview'],
    ['show failing repos', 'list_failing_repos'],
    ['which PRs need review?', 'list_review_requests'],
    ['show open issues', 'list_issues'],
    ['show stale repos', 'list_stale_repos']
  ]);
  const prompts = [...suggestions.matchAll(/data-prompt="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(prompts.length, expected.size);
  for (const prompt of prompts) {
    assert.ok(expected.has(prompt), `expected command for suggestion: ${prompt}`);
    assert.deepEqual(parseFallbackCommand(prompt), { action: expected.get(prompt) }, prompt);
  }
});

test('fallback chat retrieves open items from the loaded repositories', async () => {
  for (const [message, item] of [['show open issues', 'issues'], ['show open PRs', 'pulls'], ['show open pull requests', 'pulls']]) {
    const calls = [];
    const result = await executeDashboardCommand({
      command: parseFallbackCommand(message),
      repos,
      githubToken: 'test-token',
      requestGithub: async (path) => {
        calls.push(path);
        return [{ number: 7, title: 'Improve auth', html_url: `https://github.com/scomofo/api-service/${item}/7`, user: { login: 'scomofo' } }];
      }
    });
    assert.deepEqual(calls, [`/repos/scomofo/api-service/${item}?state=open&per_page=10`], message);
    assert.match(result.text, /#7 Improve auth/, message);
    assert.doesNotMatch(result.text, /could not find a repo/, message);
  }
});

test('executeDashboardCommand summarizes failing repositories from dashboard data', async () => {
  const result = await executeDashboardCommand({
    command: { action: 'list_failing_repos' },
    repos,
    githubToken: 'token',
    requestGithub: async () => ({})
  });

  assert.equal(result.kind, 'markdown');
  assert.match(result.text, /scomofo\/api-service/);
  assert.doesNotMatch(result.text, /scomofo\/docs/);
});

test('issue chat reads beyond a full page of pull requests', async () => {
  const calls = [];
  const result = await executeDashboardCommand({
    command: parseFallbackCommand('show open issues'),
    repos,
    githubToken: 'test-token',
    requestGithub: async (path) => {
      calls.push(path);
      if (path.endsWith('&page=2')) return [{ number: 3, title: 'Older issue', html_url: 'https://github.com/scomofo/api-service/issues/3' }];
      return Array.from({ length: 10 }, (_, number) => ({ number, title: 'Newer PR', pull_request: {} }));
    }
  });
  assert.equal(calls.length, 2);
  assert.match(result.text, /#3 Older issue/);
  assert.doesNotMatch(result.text, /Newer PR|No open issues/);
});

test('issue chat discloses a bounded search instead of claiming there are no issues', async () => {
  let calls = 0;
  const result = await executeDashboardCommand({
    command: parseFallbackCommand('show open issues'),
    repos,
    githubToken: 'test-token',
    requestGithub: async () => {
      calls++;
      return Array.from({ length: 10 }, () => ({ pull_request: {} }));
    }
  });
  assert.equal(calls, 10);
  assert.match(result.text, /incomplete/);
  assert.doesNotMatch(result.text, /No open issues/);
});

test('executeDashboardCommand fetches open pull requests for a repository', async () => {
  const calls = [];
  const result = await executeDashboardCommand({
    command: { action: 'list_pull_requests', repo: 'scomofo/api-service' },
    repos,
    githubToken: 'token',
    requestGithub: async (path) => {
      calls.push(path);
      return [
        {
          number: 7,
          title: 'Improve auth',
          html_url: 'https://github.com/scomofo/api-service/pull/7',
          user: { login: 'scomofo' }
        }
      ];
    }
  });

  assert.equal(calls[0], '/repos/scomofo/api-service/pulls?state=open&per_page=10');
  assert.match(result.text, /#7/);
  assert.match(result.text, /Improve auth/);
});

test('buildPromptContext keeps repo context compact', () => {
  const context = buildPromptContext(repos);

  assert.match(context, /scomofo\/api-service/);
  assert.match(context, /issues=2/);
  assert.ok(context.length < 1000);
});

test('buildPromptContext excludes archived repos like the dashboard UI', () => {
  const mixed = [
    ...repos,
    {
      fullName: 'scomofo/old-project',
      owner: 'scomofo',
      name: 'old-project',
      url: 'https://github.com/scomofo/old-project',
      description: 'Retired project',
      openIssues: 5,
      openPrs: 3,
      workflow: { status: 'failure', text: 'Actions failure' },
      pushedAt: new Date().toISOString(),
      language: 'JavaScript',
      isArchived: true
    }
  ];

  const context = buildPromptContext(mixed);

  assert.doesNotMatch(context, /scomofo\/old-project/);
  assert.match(context, /scomofo\/api-service/);
  assert.match(context, /scomofo\/docs/);
});

test('parseFallbackCommand understands the new read-only phrasings', () => {
  assert.deepEqual(parseFallbackCommand('overview'), { action: 'dashboard_overview' });
  assert.deepEqual(parseFallbackCommand('which PRs need review?'), { action: 'list_review_requests' });
  assert.deepEqual(parseFallbackCommand('what changed recently?'), { action: 'list_active_repos' });
  assert.deepEqual(parseFallbackCommand('show issues for scomofo/docs'), { action: 'list_issues', repo: 'scomofo/docs' });
  assert.deepEqual(parseFallbackCommand('tell me about api-service'), { action: 'summarize_repo', repo: 'api-service' });
});

test('executeDashboardCommand lists pull requests waiting on review from dashboard data', async () => {
  const withPrs = repos.map((repo) => repo.name === 'api-service'
    ? {
      ...repo,
      prs: [
        { number: 7, title: 'Improve auth', url: 'https://github.com/scomofo/api-service/pull/7', isDraft: false, reviewDecision: null, author: 'scomofo' },
        { number: 8, title: 'WIP docs', url: 'https://github.com/scomofo/api-service/pull/8', isDraft: true, reviewDecision: null, author: 'scomofo' },
        { number: 9, title: 'Approved thing', url: 'https://github.com/scomofo/api-service/pull/9', isDraft: false, reviewDecision: 'APPROVED', author: 'scomofo' }
      ]
    }
    : repo);

  const result = await executeDashboardCommand({
    command: { action: 'list_review_requests' },
    repos: withPrs,
    githubToken: 'token',
    requestGithub: async () => { throw new Error('should not call GitHub'); }
  });

  assert.match(result.text, /#7 Improve auth/);
  assert.doesNotMatch(result.text, /#8/);
  assert.doesNotMatch(result.text, /#9/);
});

test('executeDashboardCommand builds an overview without calling GitHub', async () => {
  const result = await executeDashboardCommand({
    command: { action: 'dashboard_overview' },
    repos: repos.map((repo) => ({ ...repo, commits30d: repo.name === 'api-service' ? 12 : 0, reviewNeeded: 1 })),
    githubToken: '',
    requestGithub: async () => { throw new Error('should not call GitHub'); }
  });

  assert.equal(result.kind, 'markdown');
  assert.match(result.text, /2 repositories/);
  assert.match(result.text, /1 failing CI/);
  assert.match(result.text, /Busiest: scomofo\/api-service \(12\)/);
});
