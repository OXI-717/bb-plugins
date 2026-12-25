import {copy} from '../copy';
import {GithubCliError} from './cli-failure';
import {MAX_BYTES} from './http';

type Gh = (args: string[], timeout?: number) => Promise<string>;
type Node = Record<string, any>;
interface List {nodes: Node[]; pageInfo: {hasNextPage: boolean; endCursor: string | null}}

const VIEW_MS = 30_000;
const PAGE = 'pageInfo{hasNextPage endCursor}';
// Only accounts of type User have an id here; `gh` marks every other author as an app.
const AUTHOR = 'author{login ...on User{id}}';
const COMMON = `number title body state url createdAt updatedAt ${AUTHOR} labels(first:100){nodes{name}} assignees(first:100){nodes{login}} comments(first:100,after:$comments){${PAGE} nodes{author{login} body createdAt}}`;
const ISSUE = `query($owner:String!,$name:String!,$number:Int!,$comments:String){repository(owner:$owner,name:$name){item:issueOrPullRequest(number:$number){...on Issue{${COMMON}} ...on PullRequest{${COMMON}}}}}`;
const PULL = `query($owner:String!,$name:String!,$number:Int!,$comments:String,$reviews:String,$checks:String){repository(owner:$owner,name:$name){item:pullRequest(number:$number){${COMMON} isDraft baseRefName headRefName additions deletions changedFiles reviewDecision mergeStateStatus reviews(first:100,after:$reviews){${PAGE} nodes{author{login} state body submittedAt}} reviewRequests(first:100){nodes{requestedReviewer{...on User{login} ...on Bot{login} ...on Team{name slug}}}} commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$checks){${PAGE} nodes{__typename ...on StatusContext{context state targetUrl} ...on CheckRun{name status conclusion detailsUrl}}}}}}}}}}`;

const issueLists = {comments: (item: Node): List => item.comments};
const pullLists = {
  ...issueLists,
  reviews: (item: Node): List => item.reviews,
  checks: (item: Node): List | undefined => item.commits.nodes[0]?.commit.statusCheckRollup?.contexts,
};

/** Reads one item with every page of its lists. */
async function readItem<K extends string>(
  gh: Gh, repo: string, number: number, query: string, lists: Record<K, (item: Node) => List | undefined>,
): Promise<{item: Node; rows: Record<K, Node[]>}> {
  const [owner, name] = repo.split('/');
  const names = Object.keys(lists) as K[];
  const rows = Object.fromEntries(names.map(list => [list, []])) as unknown as Record<K, Node[]>;
  const cursors = new Map<K, string>();
  const deadline = Date.now() + VIEW_MS;
  let bytes = 0;
  for (let open = names; ;) {
    const raw = await gh([
      'api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`,
      ...[...cursors].flatMap(([list, cursor]) => ['-f', `${list}=${cursor}`]),
    ], Math.max(1, deadline - Date.now()));
    // One budget for the whole item: anyone who may comment decides how many pages there are.
    bytes += Buffer.byteLength(raw, 'utf8');
    if (bytes > MAX_BYTES) throw new GithubCliError('response_too_large', null, copy.ru.server.stageApi);
    const item: Node | undefined = JSON.parse(raw)?.data?.repository?.item;
    if (!item) throw new Error(copy.ru.server.listPartial);
    const more: K[] = [];
    for (const list of open) {
      const page = lists[list](item);
      rows[list].push(...page?.nodes ?? []);
      if (!page?.pageInfo.hasNextPage) continue;
      const next = page.pageInfo.endCursor;
      if (!next || next === cursors.get(list)) throw new Error(copy.ru.server.listStuck);
      cursors.set(list, next);
      more.push(list);
    }
    if (!more.length) return {item, rows};
    open = more;
  }
}

const common = (item: Node, comments: Node[]) => ({
  ...item,
  author: {login: !item.author ? '' : item.author.id ? item.author.login : `app/${item.author.login}`},
  labels: item.labels.nodes,
  assignees: item.assignees.nodes,
  comments,
});

/** The fields of `gh issue view --json`. Like that command, it also accepts the number of a pull request. */
export async function readIssueView(gh: Gh, repo: string, number: number): Promise<Node> {
  const {item, rows} = await readItem(gh, repo, number, ISSUE, issueLists);
  return common(item, rows.comments);
}

/** The fields of `gh pr view --json`. */
export async function readPullView(gh: Gh, repo: string, number: number): Promise<Node> {
  const {item, rows} = await readItem(gh, repo, number, PULL, pullLists);
  return {
    ...common(item, rows.comments),
    reviews: rows.reviews,
    reviewRequests: item.reviewRequests.nodes.map((request: Node) => request.requestedReviewer ?? {}),
    // An unfinished check has no conclusion; `gh` prints an empty one.
    statusCheckRollup: rows.checks.map(check => check.__typename === 'CheckRun' ? {...check, conclusion: check.conclusion ?? ''} : check),
  };
}
