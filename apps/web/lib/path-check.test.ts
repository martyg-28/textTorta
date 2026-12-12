import { describe, expect, it } from 'vitest';
import { pathProblem } from './path-check';

describe('H1: pathProblem', () => {
  it.each([
    ['/', null],
    ['/api/agencies/abc/members/def', null],
    ['/invite/a%2Fb', null],
    ['/invite/%E2%82%AC%20x', null],
    ['/api/agencies/%zz', 'malformed_percent_encoding'],
    ['/api/agencies/%ED%A0%80/members', 'malformed_percent_encoding'],
    ['/invite/%', 'malformed_percent_encoding'],
    ['/invite/%C0%AF', 'malformed_percent_encoding'],
    ['/invite/a%00b', 'nul_in_segment'],
    ['/invite/\ud800', 'lone_surrogate_in_segment'],
  ])('%s -> %s', (path, expected) => {
    expect(pathProblem(path)).toBe(expected);
  });
});
