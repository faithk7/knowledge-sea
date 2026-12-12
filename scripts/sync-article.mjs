import { execFileSync } from "node:child_process";
import {
  constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse, stringify } from "yaml";

const taxonomy = "content/taxonomy.yml";
const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_LITERAL_PATHSPECS: "1" };
let failure = "读取生成结果失败";

function git(args, index, input) {
  return execFileSync("git", args, {
    env: index ? { ...env, GIT_INDEX_FILE: index } : env,
    input, stdio: "pipe", encoding: "utf8", timeout: 30000,
  }).trimEnd();
}

function completedResult(jobId) {
  const db = new DatabaseSync(".data/knowledge-sea.db", { readOnly: true });
  try {
    return db.prepare(`
      SELECT t.id AS topicId, t.created_at AS topicCreatedAt, t.result_slug AS slug,
             j.id AS jobId, j.profile_id AS profileId, j.created_at AS createdAt,
             j.started_at AS startedAt, j.finished_at AS finishedAt,
             json_extract(j.result_json, '$.title') AS title
      FROM jobs j JOIN topics t ON t.latest_job_id = j.id
      WHERE j.id = ? AND j.type = 'generate_article' AND j.status = 'done'
        AND t.status = 'done' AND t.result_slug = json_extract(j.result_json, '$.slug')
        AND t.id = json_extract(j.payload_json, '$.topicId')
    `).get(jobId);
  } finally {
    db.close();
  }
}

function regularFile(path) {
  if (!lstatSync(path).isFile() || realpathSync(path) !== resolve(path)) throw new Error();
  return readFileSync(path);
}

function articleFiles(result, head) {
  const { slug } = result;
  if (typeof slug !== "string" || slug.length > 80 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new Error();
  const folder = `content/articles/${slug}`;
  const metadata = `content/results/${slug}.json`;
  failure = "文章路径已存在或内容与任务结果不符";
  if (git(["ls-tree", head, "--", folder, metadata])) throw new Error();
  const markdown = regularFile(`${folder}/index.md`);
  const fm = parse(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown.toString())[1]);
  if (fm.slug !== slug || fm.title !== result.title || fm.source?.origin !== "generated" ||
      fm.status !== "published" || fm.access !== "free") throw new Error();

  const files = new Map([[`${folder}/index.md`, markdown]]);
  const assets = `${folder}/assets`;
  if (existsSync(assets)) {
    if (!lstatSync(assets).isDirectory()) throw new Error();
    for (const name of readdirSync(assets, { recursive: true })) {
      const path = join(assets, name);
      if (lstatSync(path).isDirectory()) continue;
      if (!/\.(png|jpe?g|gif|webp|svg)$/i.test(name)) throw new Error();
      files.set(path, regularFile(path));
    }
  }

  // Merge only terms referenced by this article, leaving local taxonomy edits untouched.
  failure = "无法合并文章分类";
  const base = parse(git(["show", `${head}:${taxonomy}`]));
  const local = parse(regularFile(taxonomy).toString());
  for (const key of ["topics", "tags"]) {
    for (const id of fm[key] ?? []) {
      if (base[key].some(term => term.id === id)) continue;
      const { label } = local[key].find(term => term.id === id);
      base[key].push({ id, label });
      files.set(taxonomy, stringify(base));
    }
  }

  failure = "生成结果文件已存在或无法写入";
  mkdirSync("content/results", { recursive: true });
  if (realpathSync("content/results") !== resolve("content/results")) throw new Error();
  const json = JSON.stringify(result, null, 2) + "\n";
  if (!existsSync(metadata)) writeFileSync(metadata, json, { flag: "wx" });
  if (regularFile(metadata).toString() !== json) throw new Error();
  files.set(metadata, json);
  return files;
}

function commit(files, head, slug) {
  failure = "Git 提交失败，请检查暂存区和 Git 身份";
  const temp = mkdtempSync(join(tmpdir(), "ks-index-"));
  const clean = join(temp, "index");
  const index = git(["rev-parse", "--git-path", "index"]);
  const lock = index + ".lock";
  const message = `content: publish ${slug}`;
  try {
    git(["read-tree", head], clean);
    for (const [path, data] of files) {
      const hash = git(["hash-object", "-w", "--stdin"], clean, data);
      git(["update-index", "--add", "--cacheinfo", "100644", hash, path], clean);
    }
    const tree = git(["write-tree"], clean);
    const oid = git(["commit-tree", tree, "-p", head, "-m", message], clean);

    // Advance the real index under Git's lock, preserving unrelated staged edits.
    copyFileSync(index, lock, constants.COPYFILE_EXCL);
    try {
      git(["diff", "--cached", "--quiet", head, "--", ...files.keys()], lock);
      git(["read-tree", "-i", "-m", head, oid], lock);
      if (git(["symbolic-ref", "HEAD"]) !== "refs/heads/main") throw new Error();
      git(["update-ref", "-m", message, "refs/heads/main", oid, head]);
      renameSync(lock, index);
    } catch (error) {
      rmSync(lock, { force: true });
      throw error;
    }
    return oid;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function sync(result) {
  failure = "请在跟踪 origin/main 的 main 分支同步";
  if (!existsSync(".git") || git(["rev-parse", "--show-toplevel"]) !== process.cwd() ||
      git(["symbolic-ref", "HEAD"]) !== "refs/heads/main" ||
      git(["rev-parse", "--symbolic-full-name", "@{upstream}"]) !== "refs/remotes/origin/main") throw new Error();
  const head = git(["rev-parse", "HEAD"]);
  failure = "请先处理本地与 origin/main 的差异或未完成的 Git 操作";
  if (head !== git(["rev-parse", "@{upstream}"]) ||
      ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]
        .some(name => existsSync(git(["rev-parse", "--git-path", name])))) throw new Error();

  const oid = commit(articleFiles(result, head), head, result.slug);
  failure = `已在 main 提交 ${oid.slice(0, 8)}，推送失败，请检查后执行 git push origin main`;
  git(["push", "--no-follow-tags", "origin", `${oid}:refs/heads/main`]);
  console.log(`文章及生成结果已同步至 origin/main（${oid.slice(0, 8)}）`);
}

try {
  const result = completedResult(process.argv[2]);
  if (!result) throw new Error();
  // Serialize concurrent publishers without holding a lock on the app database.
  failure = "等待其他文章同步超时";
  const mutex = new DatabaseSync(".data/article-sync.db");
  try {
    mutex.exec("PRAGMA busy_timeout = 60000; BEGIN EXCLUSIVE");
    sync(result);
  } finally {
    mutex.close();
  }
} catch {
  console.log(`文章已发布，自动同步未完成：${failure}`);
  process.exitCode = 1;
}
