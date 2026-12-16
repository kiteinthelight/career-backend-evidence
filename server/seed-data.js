"use strict";

// 种子数据分两类：
// 1) 与站点页面一致的真实条目（不添加未证实的奖项、指标或链接）；
// 2) 明确标注为“演示数据（非真实项目/文章）”的种子行，用于接口筛选与分页验证。
// repo_url / demo_url 在没有真实地址时保持 null，不用占位链接冒充仓库。

const TECH_POOL = [
  "Node.js / Express / SQLite",
  "Python / Flask / MySQL",
  "C++ / 数据结构",
  "微信小程序 / 云开发",
  "HTML / CSS / JavaScript",
  "Python / FastAPI / SQLite",
  "Java / Spring Boot",
  "C++ / Qt"
];

const REAL_WORKS = [
  {
    title: "纸鸢作品集 · 后端增强",
    summary:
      "在不破坏 GitHub Pages 纯静态可用性的前提下，为静态站点增加 Node.js + Express + SQLite 可选后端：作品/文章查询、Ollama 调试代理（5 秒超时降级）、请求日志与可复现压测脚本。",
    tech_stack: "Node.js / Express / SQLite / Ollama",
    repo_url: null,
    demo_url: null,
    evidence_type: "personal_project",
    created_at: "2026-12-15T09:00:00.000Z"
  },
  {
    title: "漳师小绿行 · 校园绿色出行",
    summary:
      "面向闽师大校园的低碳出行小程序。包含共享单车点位地图、步行路线推荐、绿色积分与排行榜。负责页面结构、云数据库设计与路径绘制。",
    tech_stack: "微信小程序 / 云开发 / Canvas / 地图 API",
    repo_url: null,
    demo_url: null,
    evidence_type: "coursework_and_competition",
    created_at: "2026-11-18T09:00:00.000Z"
  },
  {
    title: "算法题解库 · C++ 模板与复盘",
    summary: "按题型、模板、变式组织的个人题库，记录思路、复杂度与易错点，作为竞赛与面试的长期复习材料。",
    tech_stack: "C++ / 数据结构 / Markdown",
    repo_url: null,
    demo_url: null,
    evidence_type: "personal_project",
    created_at: "2026-11-10T09:00:00.000Z"
  },
  {
    title: "纸鸢作品集 · 纯静态站点",
    summary:
      "原生 HTML + CSS + JavaScript 手写的多页作品集，无框架、无构建，可直接部署到 GitHub Pages；内置默认隐藏的本地 AI 调试面板。",
    tech_stack: "HTML / CSS / JavaScript / Ollama / GitHub Pages",
    repo_url: null,
    demo_url: null,
    evidence_type: "personal_project",
    created_at: "2026-11-05T09:00:00.000Z"
  },
  {
    title: "校园二手交易 · 轻量后端 API",
    summary:
      "后端方向练习项目：用户与商品表设计、RESTful 接口、图片上传与分页查询，目标是在接口跑通之外补充校验、错误码与简单权限控制。",
    tech_stack: "Python / Flask / MySQL / REST",
    repo_url: null,
    demo_url: null,
    evidence_type: "practice_project",
    created_at: "2026-10-28T09:00:00.000Z"
  },
  {
    title: "学生成绩管理系统 · C++ 课设",
    summary:
      "大一程序设计课程设计：用结构体数组与文件存储实现增删改查、排序、统计与成绩单导出，重点练习输入校验与菜单状态流转。",
    tech_stack: "C++ / 文件 IO / 控制台交互",
    repo_url: null,
    demo_url: null,
    evidence_type: "course_design",
    created_at: "2026-10-20T09:00:00.000Z"
  },
  {
    title: "note-cli · 命令行笔记工具",
    summary: "自己用顺手的小工具：命令行快速记笔记、按标签检索、导出 Markdown。",
    tech_stack: "Python / argparse / JSON 存储",
    repo_url: null,
    demo_url: null,
    evidence_type: "personal_project",
    created_at: "2026-10-12T09:00:00.000Z"
  }
];

const REAL_POSTS = [
  {
    slug: "static-site-to-backend-api",
    title: "从静态站点到可选后端：接口、目录与降级边界怎么设计",
    summary:
      "记录为什么给 GitHub Pages 作品集增加 Node.js + Express + SQLite 可选后端，以及目录拆分、API 约定和不破坏纯静态浏览的约束。",
    content_path: "posts/2026-12-static-site-to-backend-api.html",
    tags: "后端,Node.js,Express,SQLite,架构",
    published_at: "2026-12-15T08:00:00.000Z"
  },
  {
    slug: "ollama-proxy-timeout",
    title: "Ollama 未启动时请求卡住：5 秒超时与结构化降级的排查记录",
    summary:
      "用会接受连接但不响应的本地端口复现上游挂起，记录修复前后耗时、日志片段、HTTP 504 降级响应与 debug_logs 落库结果。",
    content_path: "posts/2026-12-ollama-proxy-timeout.html",
    tags: "排查,Ollama,超时,Node.js,日志",
    published_at: "2026-12-14T08:00:00.000Z"
  },
  {
    slug: "sqlite-index-benchmark",
    title: "SQLite 索引前后实测：10000 条 works 的 LIKE + 排序对比",
    summary:
      "在 10000 条测试数据上对比无索引与 created_at 索引的耗时，解释为什么提升来自 ORDER BY + LIMIT，而不是 LIKE '%...%' 本身。",
    content_path: "posts/2026-12-sqlite-index-benchmark.html",
    tags: "SQLite,索引,压测,数据库",
    published_at: "2026-12-13T08:00:00.000Z"
  },
  {
    slug: "docker-local-deploy",
    title: "Docker 本地运行与日志查看：以及纯静态模式如何降级",
    summary:
      "整理多阶段 Dockerfile、compose 挂载 data 与 logs 的方式，并说明没有 Docker 或没有后端时静态站点与 AI 面板的降级路径。",
    content_path: "posts/2026-12-docker-local-deploy.html",
    tags: "Docker,部署,日志,降级",
    published_at: "2026-12-12T08:00:00.000Z"
  },
  {
    slug: "miniprogram-cloud",
    title: "从零跑通一个微信小程序云开发项目：我踩过的 5 个坑",
    summary:
      "第一次做真正要给别人用的小程序：环境配置、云函数调用、数据库权限、真机调试白屏，以及 setData 时机。",
    content_path: "posts/2026-11-miniprogram-cloud.html",
    tags: "小程序,云开发,踩坑",
    published_at: "2026-11-18T08:00:00.000Z"
  }
];

function isoDaysBefore(baseIso, days) {
  const base = new Date(baseIso).getTime();
  return new Date(base - days * 24 * 60 * 60 * 1000).toISOString();
}

function buildWorks() {
  const works = REAL_WORKS.map((item) => ({ ...item }));
  for (let i = 1; i <= 25; i += 1) {
    const no = String(i).padStart(2, "0");
    const tech = TECH_POOL[(i - 1) % TECH_POOL.length];
    works.push({
      title: `演示作品 D${no} · 种子数据（非真实项目）`,
      summary: `演示条目：用于验证 /api/works 的技术栈筛选与 limit 上限，不代表真实项目经历。技术栈分组：${tech}。`,
      tech_stack: tech,
      repo_url: null,
      demo_url: null,
      evidence_type: "demo_seed",
      created_at: isoDaysBefore("2026-09-30T09:00:00.000Z", i * 2)
    });
  }
  return works;
}

function buildPosts() {
  const posts = REAL_POSTS.map((item) => ({ ...item }));
  for (let i = 1; i <= 27; i += 1) {
    const no = String(i).padStart(2, "0");
    posts.push({
      slug: `demo-post-s${no}`,
      title: `演示文章 S${no} · 种子数据（非真实发布）`,
      summary: "演示条目：用于验证 /api/posts 的标签筛选、排序与 limit 上限，不对应真实文章。",
      content_path: null,
      tags: i % 2 === 0 ? "演示,种子数据,后端" : "演示,种子数据,数据库",
      published_at: isoDaysBefore("2026-10-05T08:00:00.000Z", i * 2)
    });
  }
  return posts;
}

const WORKS = buildWorks();
const POSTS = buildPosts();

module.exports = { REAL_WORKS, REAL_POSTS, WORKS, POSTS, TECH_POOL };
