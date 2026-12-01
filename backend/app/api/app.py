"""Application factory for the MVP-08 REST surface."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any

from fastapi import APIRouter, FastAPI
from fastapi.responses import HTMLResponse, JSONResponse, Response

from app.agenttools import mcp_routes as agenttools_routes
from app.api import routes
from app.api.errors import ApiError, envelope, install_error_handlers
from app.boot import check_spec_on_startup
from app.config import settings
from app.db.connection import RETRY_WARN_RATIO, Database
from app.git.repo import CanonicalRepo
from app.pool import routes as pool_routes
from app.relay import routes as relay_routes
from app.spec import R10_ALLOWLIST_COUNTS, R10_TRANSITION_EDGE_COUNT
from app.wording import routes as wording_routes

API_PREFIX = "/api/v1"

#: The human entry page. Humans reach the API from a browser by port, so the
#: root is the one address they will open first -- answering 404 there made a
#: healthy server look broken (the coordinator hit exactly this). The human UI
#: is the Agent Office on 4174; this page only lists the doors.
_LANDING_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Agent 协作平台 · 入口</title>
<style>
  body { margin: 0; padding: 3rem 2rem; background: #faf8f5; color: #1a1a1a;
         font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
  h1 { font-size: 1.15rem; margin: 0 0 0.3rem; }
  h1 span { color: #1a7f37; }
  p { color: #5f5c56; margin: 0.2rem 0 1.2rem; }
  ul { list-style: none; padding: 0; max-width: 46rem; }
  li { padding: 0.55rem 0.8rem; border: 1px solid #d8d4cd; border-radius: 4px;
       margin-bottom: 0.4rem; }
  a { color: #1f5fbf; text-decoration: none; }
  a:hover { text-decoration: underline; }
  code { color: #5f5c56; }
</style>
</head>
<body>
<h1>Agent 协作平台 · 后端<span>已启动</span></h1>
<p>人类界面是 Agent Office（独立应用）：
   <a href="http://127.0.0.1:4174">http://127.0.0.1:4174</a>
   （在 Agent Office 仓单独启动）</p>
<ul>
  <li><a href="/health">/health</a> — 存活与配置摘要</li>
  <li><a href="/docs">/docs</a> — OpenAPI 交互文档（全部动词可在此试）</li>
  <li><a href="/spec/status">/spec/status</a> — 规范一致性（90 项）</li>
  <li><code>/api/v1/*</code> — REST API 前缀；示例
      <a href="/api/v1/projects">/api/v1/projects</a></li>
</ul>
</body>
</html>
"""

#: Hostnames accepted in the Host header. R10 §5 binds v1 to localhost; checking
#: the header as well is what stops a DNS-rebinding page from driving the
#: scheduler through the browser (docs/prep/MVP-08/README.md D-6 -- internal design doc, not in this repo).
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "[::1]"})


def health_payload(database: Database, *, version: str) -> dict[str, Any]:
    """``/health`` 的正文（入口与测试共用一份）。

    ``begin_retries`` 是**进程启动以来** ``BEGIN`` 撞上瞬时竞态、重开连接重试的
    次数（见 ``Database``）。它是读数不是错误数：每次自增都说明那一次已经被兜住
    了。一直为 0 是常态；持续增长说明这台机器的 WAL 首开很吵，值得看一眼。

    ``begin_retry_codes`` 是同一批重试按 SQLite 错误名的分桶。总数看不出撞的是
    「打开撞关闭」还是「WAL 恢复」，分桶能：``SQLITE_READONLY_RECOVERY`` 意味着
    后者 —— 那是要单独看待的一类。

    ``begin_retry_ratio`` / ``begin_retries_degraded`` 是**阈值**：分母是底层
    BEGIN 尝试数（``begin_begins + begin_retries``），样本不足
    ``RETRY_WARN_MIN_BEGINS`` 时不判。越过线时 ``warnings`` 里给一条人话 ——
    ``status`` 仍然是 ``ok``：存活探针不该因为一条重试率就被编排当成进程死了，
    降级写在 warnings 与 degraded 里，让人和脚本各取所需。

    这些都在顶层而不是 ``config`` 里：运行时读数，不是配置。只统计后端这个实例
    —— worker 进程各自持有自己的 ``Database``，它们的计数不在这里。

    ``begin_exhausted`` / ``db_body_errors`` / ``db_keeper`` 是 2026-12-01 加的：
    只有"重试了几次"，永远分不清"窗口比预算长"和"错误根本不在 BEGIN 上"。前者
    按错误名分桶（重试用尽 = 真的失败了），后者是事务体内（含 commit）的失败
    —— 那一类**不重试**，所以它一旦不为空，就不是重试预算能解决的问题。
    """
    health = database.retry_health()
    warnings: list[dict[str, Any]] = []
    if health["degraded"]:
        warnings.append(
            {
                "code": "db.begin_retry_ratio",
                "message": (
                    f"BEGIN 重试率 {health['ratio']:.1%} 越过 {RETRY_WARN_RATIO:.0%}："
                    "WAL 首开在反复重建 shm。看 begin_retry_codes 分辨是 "
                    "SQLITE_READONLY 还是 SQLITE_READONLY_RECOVERY。"
                ),
                "begin_retries": health["retries"],
                "begin_begins": health["begins"],
            }
        )
    if health["exhausted"]:
        warnings.append(
            {
                "code": "db.begin_exhausted",
                "message": (
                    f"BEGIN 重试用尽 {sum(health['exhausted'].values())} 次"
                    f"（{health['exhausted']}）：退避预算不够，或者有别的东西在按住库。"
                    "stderr 里有每次的时间线。"
                ),
            }
        )
    if health["body_errors"]:
        warnings.append(
            {
                "code": "db.body_error",
                "message": (
                    f"事务体内失败 {sum(health['body_errors'].values())} 次"
                    f"（{health['body_errors']}）：这一类重试管不到，"
                    "问题不在退避长短上。"
                ),
            }
        )
    return {
        "status": "ok",
        "service": "agent-platform-mvp",
        "version": version,
        "config": settings.summary(),
        "begin_retries": health["retries"],
        "begin_retry_codes": health["codes"],
        "begin_begins": health["begins"],
        "begin_retry_ratio": health["ratio"],
        "begin_retries_degraded": health["degraded"],
        "begin_exhausted": health["exhausted"],
        "db_body_errors": health["body_errors"],
        "db_keeper": health["keeper"],
        "warnings": warnings,
    }


def create_app(database: Database | None = None, repo: CanonicalRepo | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_: FastAPI):
        settings.ensure_dirs()
        # 规范校验必须在真实启动路径上：`@app.on_event("startup")` 在传入
        # 自定义 lifespan 时不会执行，这里才是唯一会被 Starlette 调用的地方。
        check_spec_on_startup()
        app.state.database.initialize()
        # 常驻连接：WAL 模式下"最后一个连接关闭就删 -wal/-shm"，下一个连接要重建
        # shm 并做恢复 —— 那个窗口里 BEGIN IMMEDIATE 会拿 SQLITE_READONLY。
        # 实测带 keeper 约 2 万次 BEGIN 零失败，不带是 1.5%（见 Database.open_keeper）。
        # 只关自己开的：外面若已经有一个，退出时不该替它做主。
        keeper = settings.db_keeper_enabled and app.state.database.open_keeper()
        try:
            yield
        finally:
            if keeper:
                app.state.database.close_keeper()

    app = FastAPI(
        title="Agent Collaboration Platform — MVP",
        version="0.1.0",
        lifespan=lifespan,
        description=(
            "多 Harness Agent 协作与调度平台 MVP。"
            f"规范基线：R10（迁移边 {R10_TRANSITION_EDGE_COUNT} 条，"
            f"allowlist {R10_ALLOWLIST_COUNTS['UNION']} 项）。"
        ),
    )
    app.state.database = database if database is not None else Database()
    # The publish proxy needs the canonical repository, and tests must be able
    # to point it at a temp one; defaulting it inside the route made the
    # alternates check compare against the repository root's path.
    app.state.canonical_repo = repo if repo is not None else CanonicalRepo.from_settings()

    install_error_handlers(app)

    @app.middleware("http")
    async def _loopback_only(request, call_next):
        raw = request.headers.get("host", "")
        hostname = raw.rsplit(":", 1)[0] if raw else ""
        if hostname not in LOOPBACK_HOSTS:
            error = ApiError(
                "auth.host_header_rejected", 400, "requests are accepted from loopback only"
            )
            return JSONResponse(status_code=400, content=envelope(error))
        # No CORS middleware is installed: the Agent Office reaches the API
        # through its own gateway, so the scheduler is not driveable from an
        # arbitrary page.
        return await call_next(request)

    api = APIRouter(prefix=API_PREFIX)
    api.include_router(routes.management)
    api.include_router(routes.adapter)
    api.include_router(routes.human)
    api.include_router(routes.review)
    api.include_router(routes.allocation)
    api.include_router(routes.ledger)
    api.include_router(routes.read)
    # The platform's quota pool: a harness CLI is pointed at these routes when
    # its own provider is out of quota, and the platform answers with a model
    # from the pool.  It is a model surface, not a dispatcher.
    api.include_router(pool_routes.router)
    # 平台的工具（MCP）：正常的 CLI 用它自己的循环，通过这里调平台的工具。
    # 同一个工具表还有一个"平台代执行"的用法，见 app/agenttools/cli.py。
    api.include_router(agenttools_routes.router)
    # 平台自己的"翻译"：把机器写的文本翻成人话（界面上只显示人话）。
    api.include_router(wording_routes.router)
    # 转接：人写一封信（`docs/notes/relay-mode.md` §16）。作者是令牌主体本人，
    # 预检与邮局同一套判据，落盘之后由 `app.relay.worker` 投递。
    api.include_router(relay_routes.router)
    app.include_router(api)

    @app.get("/", include_in_schema=False)
    def landing() -> HTMLResponse:
        """The human entry page (static; the UI is the Agent Office on 4174)."""
        return HTMLResponse(_LANDING_HTML)

    @app.get("/favicon.ico", include_in_schema=False)
    def favicon() -> Response:
        """Quiet 204 so browsers stop logging a 404 for an icon nobody needs."""
        return Response(status_code=204)

    return app
