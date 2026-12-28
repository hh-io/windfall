package web

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/hh-io/windfall/internal/config"
	"github.com/hh-io/windfall/internal/history"
)

const testToken = "0123456789abcdef0123"

func newTestServer(t *testing.T, token string, recs []history.Record) *Server {
	t.Helper()
	dir := t.TempDir()
	cfg := config.Default()
	cfg.StatePath = filepath.Join(dir, "state.json")
	cfg.History.Path = filepath.Join(dir, "history.jsonl")
	cfg.Web = config.WebConfig{Listen: "127.0.0.1:0", Token: token}
	if len(recs) > 0 {
		if err := history.Append(cfg.History.Path, recs); err != nil {
			t.Fatal(err)
		}
	}
	return New(Options{Config: &cfg, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Version: "test"})
}

func do(t *testing.T, s *Server, req *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

func get(t *testing.T, s *Server, target string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, target, nil)
	req.Host = "127.0.0.1:8120"
	return do(t, s, req)
}

// 没配口令时只认回环地址的 Host。恶意网页把自家域名解析到 127.0.0.1(DNS 重绑定)时,
// 浏览器带来的 Host 是那个域名,必须挡下——否则任何网页都能读写本机的规则。
func TestNoTokenRejectsForeignHost(t *testing.T) {
	s := newTestServer(t, "", nil)
	for host, want := range map[string]int{
		"127.0.0.1:8120":    http.StatusOK,
		"localhost:8120":    http.StatusOK,
		"[::1]:8120":        http.StatusOK,
		"evil.example:8120": http.StatusForbidden,
		"192.168.1.5:8120":  http.StatusForbidden,
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/meta", nil)
		req.Host = host
		if got := do(t, s, req).Code; got != want {
			t.Errorf("Host=%s: 状态码 %d,想要 %d", host, got, want)
		}
	}
}

func TestTokenRequired(t *testing.T) {
	s := newTestServer(t, testToken, nil)

	if got := get(t, s, "/api/meta").Code; got != http.StatusUnauthorized {
		t.Errorf("未登录访问接口应为 401,得到 %d", got)
	}
	page := get(t, s, "/")
	if page.Code != http.StatusSeeOther || page.Header().Get("Location") != "/login" {
		t.Errorf("未登录访问页面应跳到登录页,得到 %d %q", page.Code, page.Header().Get("Location"))
	}
	// 登录页要用的样式与字体不能被鉴权挡住,否则登录页本身是裸的。
	if got := get(t, s, "/css/app.css").Code; got != http.StatusOK {
		t.Errorf("样式表应当免鉴权,得到 %d", got)
	}
	// Web App 打包时拉取的 manifest 与图标同理,被挡到登录页就拿不到图标。
	for _, p := range []string{"/manifest.json", "/icon-512.png", "/icon.svg"} {
		if got := get(t, s, p).Code; got != http.StatusOK {
			t.Errorf("%s 应当免鉴权,得到 %d", p, got)
		}
	}

	req := httptest.NewRequest(http.MethodGet, "/api/meta", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	if got := do(t, s, req).Code; got != http.StatusOK {
		t.Errorf("Bearer 口令应当放行,得到 %d", got)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/meta", nil)
	req.Header.Set("Authorization", "Bearer wrong-token-wrong-token")
	if got := do(t, s, req).Code; got != http.StatusUnauthorized {
		t.Errorf("错误口令应为 401,得到 %d", got)
	}
}

// 配了口令时 Host 不再受限:经反向代理访问正是要配口令的场景。
func TestTokenAllowsAnyHost(t *testing.T) {
	s := newTestServer(t, testToken, nil)
	req := httptest.NewRequest(http.MethodGet, "/api/meta", nil)
	req.Host = "sentry.example.com"
	req.AddCookie(&http.Cookie{Name: cookieName, Value: s.session})
	if got := do(t, s, req).Code; got != http.StatusOK {
		t.Errorf("带口令 Cookie 经其他域名访问应当放行,得到 %d", got)
	}
}

func TestLoginFlow(t *testing.T) {
	s := newTestServer(t, testToken, nil)
	login := func(token, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(url.Values{"token": {token}}.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Host = "127.0.0.1:8120"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		return do(t, s, req)
	}

	bad := login("nope", "http://127.0.0.1:8120")
	if loc := bad.Header().Get("Location"); loc != "/login?failed=1" {
		t.Fatalf("口令错误应回到登录页并带提示,得到 %q", loc)
	}
	if len(bad.Result().Cookies()) != 0 {
		t.Fatal("口令错误不该下发 Cookie")
	}
	failedPage := get(t, s, "/login?failed=1")
	if !strings.Contains(failedPage.Body.String(), "口令不对") {
		t.Fatal("登录页应当显示口令错误的提示")
	}

	if got := login(testToken, "https://evil.example").Code; got != http.StatusForbidden {
		t.Fatalf("跨站提交登录应当被拒,得到 %d", got)
	}

	ok := login(testToken, "http://127.0.0.1:8120")
	cookies := ok.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("登录成功应下发 HttpOnly + SameSite=Strict 的 Cookie,得到 %+v", cookies)
	}
	if strings.Contains(cookies[0].Value, testToken) {
		t.Fatal("Cookie 里不该出现口令原文")
	}
}

// 写操作校验来源:没配口令时全靠 Host 判断,跨站表单可以带着 127.0.0.1 的 Host 提交。
func TestCrossOriginWriteRejected(t *testing.T) {
	s := newTestServer(t, "", nil)
	req := httptest.NewRequest(http.MethodPost, "/api/meta", nil)
	req.Host = "127.0.0.1:8120"
	req.Header.Set("Origin", "https://evil.example")
	if got := do(t, s, req).Code; got != http.StatusForbidden {
		t.Errorf("跨站写请求应为 403,得到 %d", got)
	}
}

func TestSecurityHeaders(t *testing.T) {
	s := newTestServer(t, "", nil)
	rec := get(t, s, "/")
	csp := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "script-src 'self'") || strings.Contains(csp, "unsafe-inline") {
		t.Errorf("CSP 必须禁止内联脚本: %q", csp)
	}
	// no-referrer 会让浏览器提交登录表单时发出 Origin: null,被同源检查拒掉;
	// httptest 不模拟浏览器的这一行为,只能直接守住响应头。
	if got := rec.Header().Get("Referrer-Policy"); got != "same-origin" {
		t.Errorf("Referrer-Policy = %q,应为 same-origin", got)
	}
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "/js/app.js") {
		t.Errorf("首页没有正常返回: %d", rec.Code)
	}
	// 登录页是模板,原样发出去只会露出模板语法。
	if got := get(t, s, "/login.html").Code; got != http.StatusNotFound {
		t.Errorf("/login.html 不该被当成静态文件发出,得到 %d", got)
	}
}

func rec(kind history.Kind, pn, title string, at time.Time, cents int64, dims map[string]string) history.Record {
	return history.Record{
		Time: at, Kind: kind, Region: "CN", Category: "mac", PartNumber: pn,
		Title: title, URL: "https://example.invalid/" + pn, PriceCents: cents, Currency: "CNY",
		Dimensions: dims, FirstSeen: at,
	}
}

func TestHistoryAPI(t *testing.T) {
	day := func(d int) time.Time { return time.Date(2026, 6, d, 10, 0, 0, 0, time.UTC) }
	const pro = "翻新 14 英寸 MacBook Pro Apple M5 Pro 芯片 (配备 12 核中央处理器和 16 核图形处理器) - 深空黑色"
	const air = "翻新 13 英寸 MacBook Air Apple M4 芯片 (配备 10 核中央处理器和 8 核图形处理器) - 午夜色"
	mem48 := map[string]string{"refurbClearModel": "macbookpro", "tsMemorySize": "48gb", "dimensionCapacity": "1tb"}
	mem16 := map[string]string{"refurbClearModel": "macbookair", "tsMemorySize": "16gb", "dimensionCapacity": "256gb"}
	noMem := map[string]string{"refurbClearModel": "macbookpro", "dimensionCapacity": "1tb"}
	s := newTestServer(t, "", []history.Record{
		rec(history.KindListed, "P1", pro, day(1), 2059900, mem48),
		rec(history.KindDelisted, "P1", pro, day(3), 2059900, mem48),
		rec(history.KindListed, "P1", pro, day(10), 1999900, mem48),
		rec(history.KindListed, "A1", air, day(2), 649900, mem16),
		rec(history.KindListed, "P2", pro, day(4), 2199900, noMem),
		rec(history.KindDelisted, "P2", pro, day(5), 2199900, noMem),
	})

	var resp historyResponse
	decode := func(target string) {
		t.Helper()
		r := get(t, s, target)
		if r.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", target, r.Code, r.Body)
		}
		resp = historyResponse{}
		if err := json.Unmarshal(r.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
	}

	decode("/api/history?region=CN&category=mac&chip=M5+Pro&memory=48gb")
	if len(resp.Groups) != 1 {
		t.Fatalf("应只剩一个配置,得到 %d", len(resp.Groups))
	}
	g := resp.Groups[0]
	if len(g.Sales) != 2 || !g.OnSale || g.Low != 1999900 || g.High != 2059900 || g.Current != 1999900 {
		t.Errorf("配置汇总不对: %+v", g)
	}
	if g.Symbol != "RMB " {
		t.Errorf("货币符号应当来自 apple 包的符号表,得到 %q", g.Symbol)
	}
	// 缺内存维度的那次售卖要如实报出来,否则「查不到」与「查不了」一模一样。
	if resp.UnknownMemory != 1 {
		t.Errorf("unknown_memory 应为 1,得到 %d", resp.UnknownMemory)
	}
	// 级联分面:Models 保留同分类全部机型并附带可读名称;Chips 保留同级可选(本例未限机型);
	// Memory 受已选芯片 M5 Pro 约束,只剩 48gb,不再混入 MacBook Air 的 16gb。
	if len(resp.Options.Models) != 2 || resp.Options.Models[0].Label != "MacBook Air" || resp.Options.Models[1].Label != "MacBook Pro" {
		t.Errorf("机型候选应按货架次序排列并带展示名,得到 %+v", resp.Options.Models)
	}
	if len(resp.Options.Chips) != 2 || resp.Options.Chips[0].Value != "M5 Pro" {
		t.Errorf("芯片候选应新代次在前且不因自身筛选消失,得到 %+v", resp.Options.Chips)
	}
	if len(resp.Options.Memory) != 1 || resp.Options.Memory[0].Value != "48gb" {
		t.Errorf("选中 M5 Pro 后内存候选应级联收窄为 48gb,得到 %+v", resp.Options.Memory)
	}

	// 选中机型后,芯片与内存级联收窄到该机型。
	decode("/api/history?region=CN&category=mac&model=macbookpro")
	if len(resp.Options.Chips) != 1 || resp.Options.Chips[0].Value != "M5 Pro" {
		t.Errorf("限定 macbookpro 后芯片候选应只剩 M5 Pro,得到 %+v", resp.Options.Chips)
	}

	// 下限筛选与按 keys 精确取单配置。
	decode("/api/history?region=CN&category=mac&min_memory_gb=32")
	if len(resp.Groups) != 1 || resp.Groups[0].Memory != "48gb" {
		t.Errorf("min_memory_gb=32 应只命中 48gb,得到 %+v", resp.Groups)
	}
	if len(resp.Options.Storage) != 1 || resp.Options.Storage[0].Value != "1tb" {
		t.Errorf("min_memory_gb=32 后存储候选应级联收窄为 1tb,得到 %+v", resp.Options.Storage)
	}
	decode("/api/history?region=CN&category=mac&min_storage_gb=1024")
	if len(resp.Groups) != 2 {
		t.Errorf("min_storage_gb=1024 应命中两个 1tb 配置,得到 %+v", resp.Groups)
	}
	targetKey := resp.Groups[0].Key
	decode("/api/history?region=CN&category=mac&keys=" + targetKey)
	if len(resp.Groups) != 1 || resp.Groups[0].Key != targetKey {
		t.Errorf("按 keys 查询应精确返回目标配置,得到 %+v", resp.Groups)
	}
	if len(resp.Options.Models) != 0 {
		t.Errorf("按 keys 查询应跳过级联分面计算,得到 %+v", resp.Options)
	}
	for _, badTarget := range []string{
		"/api/history?region=CN&category=mac&min_memory_gb=-1",
		"/api/history?region=CN&category=mac&min_memory_gb=abc",
		"/api/history?region=CN&category=mac&min_storage_gb=-5",
		"/api/history?region=CN&category=mac&min_storage_gb=1tb",
	} {
		if code := get(t, s, badTarget).Code; code != http.StatusBadRequest {
			t.Errorf("%s 应返回 400,得到 %d", badTarget, code)
		}
	}

	decode("/api/history?region=CN&category=mac&status=off")
	for _, g := range resp.Groups {
		if g.OnSale {
			t.Errorf("status=off 不该返回在售配置: %s", g.Title)
		}
	}
	decode("/api/history?region=CN&category=mac&q=a1")
	if len(resp.Groups) != 1 || resp.Groups[0].Sales[0].PartNumber != "A1" {
		t.Errorf("按货号搜索应命中 A1,得到 %+v", resp.Groups)
	}
	// 搜索不是正则:输入括号不该报错。
	decode("/api/history?region=CN&category=mac&q=" + url.QueryEscape("(配备"))
	if len(resp.Groups) != 3 {
		t.Errorf("按标题片段搜索应命中全部三个配置,得到 %d", len(resp.Groups))
	}
}

func TestHistoryAPIWithoutArchive(t *testing.T) {
	s := newTestServer(t, "", nil)
	r := get(t, s, "/api/history?region=CN&category=mac")
	if r.Code != http.StatusOK || !strings.Contains(r.Body.String(), `"groups":[]`) {
		t.Fatalf("档案尚未生成时应返回空结果而不是报错: %d %s", r.Code, r.Body)
	}
}

func TestSortedOptions(t *testing.T) {
	got := sortedOptions(map[string]int{"128gb": 1, "16gb": 1, "1tb": 1, "512gb": 1, "8tb": 1})
	want := []string{"16gb", "128gb", "512gb", "1tb", "8tb"}
	for i, o := range got {
		if o.Value != want[i] {
			t.Fatalf("容量应按大小排序,得到 %+v", got)
		}
	}
	chips := sortedOptions(map[string]int{"M10": 1, "M4 Pro": 1, "M4": 1, "M5 Max": 1})
	if chips[0].Value != "M4" || chips[3].Value != "M10" {
		t.Fatalf("芯片应按自然序排序,得到 %+v", chips)
	}
}

func TestHistoryCacheReusesAndRefreshesGroups(t *testing.T) {
	t0 := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	dims := map[string]string{"refurbClearModel": "macmini"}
	s := newTestServer(t, "", []history.Record{
		rec(history.KindListed, "M1", "翻新 Mac mini Apple M4 芯片", t0, 450000, dims),
	})

	g1, err := s.history.groups()
	if err != nil || len(g1) != 1 {
		t.Fatalf("首次读取应得到 1 组: %v %v", g1, err)
	}
	g2, err := s.history.groups()
	if err != nil || &g1[0] != &g2[0] {
		t.Fatal("档案文件未变动时应直接复用已缓存的全量分组切片")
	}

	if err := history.Append(s.cfg.History.Path, []history.Record{
		rec(history.KindListed, "M2", "翻新 Mac mini Apple M4 Pro 芯片", t0.Add(time.Hour), 750000, dims),
	}); err != nil {
		t.Fatal(err)
	}
	g3, err := s.history.groups()
	if err != nil || len(g3) != 2 {
		t.Fatalf("档案追加新记录后缓存应自动刷新为 2 组,得到 %d (%v)", len(g3), err)
	}
}
