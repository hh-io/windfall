package web

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hh-io/windfall/internal/apple"
	"github.com/hh-io/windfall/internal/catalog"
	"github.com/hh-io/windfall/internal/filter"
	"github.com/hh-io/windfall/internal/history"
)

// historyCache 按文件大小与修改时间缓存折叠后的档案。
// 档案只追加不改写,两者都没变就一定是同一份内容;而折叠几万行要几十毫秒,
// 筛选栏每点一下都重读一遍没有必要。
type historyCache struct {
	path string

	mu        sync.Mutex
	size      int64
	mod       time.Time
	recs      []history.Record
	sales     []history.Sale
	allGroups []history.Group
	bad       int
}

func (c *historyCache) load() ([]history.Sale, int, error) {
	if err := c.refresh(); err != nil {
		return nil, 0, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sales, c.bad, nil
}

// groups 返回全量记录按配置分好的组(与历史价格页共用 history.Select)。
// 货架页与规则预览都要读它,结果只随档案文件变化,缓存后无需在每次筛选点击时
// 对几万次历史售卖重复做标题正则解析与摘要计算。
func (c *historyCache) groups() ([]history.Group, error) {
	if err := c.refresh(); err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.allGroups, nil
}

// records 返回原始记录(按写入顺序)。概览页的「最近变动」要看逐条的调价,折叠后就没了。
func (c *historyCache) records() ([]history.Record, error) {
	if err := c.refresh(); err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.recs, nil
}

func (c *historyCache) refresh() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	fi, err := os.Stat(c.path)
	if err != nil {
		return err
	}
	if c.sales != nil && fi.Size() == c.size && fi.ModTime().Equal(c.mod) {
		return nil
	}
	recs, bad, err := history.Read(c.path)
	if err != nil {
		return err
	}
	sales := history.Fold(recs)
	groups, _ := history.Select(sales, history.Filter{})
	c.recs, c.sales, c.allGroups, c.bad = recs, sales, groups, bad
	c.size, c.mod = fi.Size(), fi.ModTime()
	return nil
}

type pricePoint struct {
	At    time.Time `json:"at"`
	Cents int64     `json:"cents"`
}

type saleJSON struct {
	PartNumber   string    `json:"part_number"`
	Title        string    `json:"title"`
	URL          string    `json:"url"`
	ListedAt     time.Time `json:"listed_at"`
	ListedApprox bool      `json:"listed_approx"`
	// DelistedAt 为 null 表示仍在架。
	DelistedAt     *time.Time   `json:"delisted_at"`
	DelistedApprox bool         `json:"delisted_approx"`
	Prices         []pricePoint `json:"prices"`
}

type groupJSON struct {
	Key      string `json:"key"`
	Title    string `json:"title"`
	URL      string `json:"url"`
	Region   string `json:"region"`
	Category string `json:"category"`
	Currency string `json:"currency"`
	// Symbol 是价格前缀。坐标轴刻度要在浏览器里格式化,符号表只维护在 apple 包一处。
	Symbol string `json:"symbol"`

	Chip       string `json:"chip"`
	CPUCores   int    `json:"cpu_cores"`
	GPUCores   int    `json:"gpu_cores"`
	Nano       bool   `json:"nano"`
	Model      string `json:"model"`
	ModelLabel string `json:"model_label,omitempty"`
	Size       string `json:"size,omitempty"`
	Memory     string `json:"memory"`
	Storage    string `json:"storage"`
	Color      string `json:"color,omitempty"`

	OnSale  bool       `json:"on_sale"`
	Low     int64      `json:"low"`
	High    int64      `json:"high"`
	Current int64      `json:"current"`
	Sales   []saleJSON `json:"sales"`
}

type optionJSON struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
	Count int    `json:"count"`
}

type historyOptions struct {
	Models  []optionJSON `json:"models"`
	Chips   []optionJSON `json:"chips"`
	Memory  []optionJSON `json:"memory"`
	Storage []optionJSON `json:"storage"`
}

type historyResponse struct {
	// TotalSales 是整个档案的售卖次数,Since 是档案里最早的上架时刻。
	TotalSales int        `json:"total_sales"`
	Since      *time.Time `json:"since"`
	BadLines   int        `json:"bad_lines"`
	// UnknownMemory 是只因缺内存维度而无法判断是否匹配的售卖数。
	UnknownMemory int            `json:"unknown_memory"`
	Truncated     bool           `json:"truncated"`
	Groups        []groupJSON    `json:"groups"`
	Options       historyOptions `json:"options"`
}

// maxGroups 是一次返回的配置数上限。不加筛选地查一个大分类可能有上千个配置,
// 列表再长也没人会往下翻,只会让浏览器卡住。
const maxGroups = 300

// handleHistory 按地区、分类与规格查询历史档案。
// 参数中多个取值用逗号分隔(之间是 OR),与 -history 的写法一致。
func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.History.IsEnabled() {
		writeError(w, http.StatusConflict, "配置里 history.enabled 为 false,没有历史档案可查")
		return
	}
	sales, bad, err := s.history.load()
	if errors.Is(err, fs.ErrNotExist) {
		writeJSON(w, historyResponse{Groups: []groupJSON{}, Options: emptyOptions()})
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "读取历史档案失败: "+err.Error())
		return
	}

	q := r.URL.Query()
	region, category := q.Get("region"), q.Get("category")
	scoped := history.Query{Regions: splitParam(region), Categories: splitParam(category)}
	query := scoped
	query.Models = splitParam(q.Get("model"))
	query.Chips = splitParam(q.Get("chip"))
	query.Memory = splitParam(q.Get("memory"))
	query.Storage = splitParam(q.Get("storage"))
	if v := strings.TrimSpace(q.Get("min_memory_gb")); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "min_memory_gb 必须是非负整数")
			return
		}
		query.MinMemoryGB = n
	}
	if v := strings.TrimSpace(q.Get("min_storage_gb")); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "min_storage_gb 必须是非负整数")
			return
		}
		query.MinStorageGB = n
	}
	if v := q.Get("nano"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			writeError(w, http.StatusBadRequest, "nano 只能是 true 或 false")
			return
		}
		query.NanoTexture = &b
	}

	f, err := query.Filter()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	groups, unknown := history.Select(sales, f)

	keys := splitParam(q.Get("keys"))
	var keySet map[string]bool
	if len(keys) > 0 {
		keySet = make(map[string]bool, len(keys))
		for _, k := range keys {
			keySet[k] = true
		}
	}

	status, text := q.Get("status"), strings.ToLower(strings.TrimSpace(q.Get("q")))
	resp := historyResponse{
		TotalSales: len(sales), BadLines: bad, UnknownMemory: unknown,
		Groups: []groupJSON{}, Options: emptyOptions(),
	}
	if len(sales) > 0 {
		first := sales[0].ListedAt
		resp.Since = &first
	}
	for _, g := range groups {
		if keySet != nil && !keySet[g.Key] {
			continue
		}
		onSale := g.Latest().DelistedAt.IsZero()
		if (status == "on" && !onSale) || (status == "off" && onSale) {
			continue
		}
		if text != "" && !groupContains(g, text) {
			continue
		}
		if len(resp.Groups) == maxGroups {
			resp.Truncated = true
			break
		}
		resp.Groups = append(resp.Groups, toGroupJSON(g))
	}

	// 按 keys 精确取配置历史(价格页内嵌走势图)时不需要级联候选表,省掉无谓遍历。
	if keySet == nil {
		var baseGroups []history.Group
		if !hasSpecFilter(query) {
			baseGroups = groups
		}
		opts, err := collectCascadingOptions(sales, baseGroups, scoped, query, category)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		resp.Options = opts
	}
	writeJSON(w, resp)
}

func toGroupJSON(g history.Group) groupJSON {
	latest := g.Latest()
	spec := filter.ParseSpec(latest.Title)
	lo, hi := g.PriceRange()
	model := latest.Dimensions[history.ModelDimension]
	out := groupJSON{
		Key: g.Key, Title: latest.Title, URL: latest.URL,
		Region: latest.Region, Category: latest.Category,
		Currency: latest.Currency, Symbol: apple.CurrencySymbol(latest.Currency),
		Chip: spec.Chip, CPUCores: spec.CPUCores, GPUCores: spec.GPUCores, Nano: spec.NanoTexture,
		Model:      model,
		ModelLabel: catalog.SPU{Category: latest.Category, Model: model}.Label(),
		Size:       latest.Dimensions[catalog.SizeDimension],
		Memory:     latest.Dimensions[apple.MemoryDimension],
		Storage:    latest.Dimensions[apple.CapacityDimension],
		Color:      latest.Dimensions[history.ColorDimension],
		OnSale:     latest.DelistedAt.IsZero(),
		Low:        lo, High: hi, Current: latest.Price(),
		Sales: make([]saleJSON, 0, len(g.Sales)),
	}
	for _, s := range g.Sales {
		sj := saleJSON{
			PartNumber: s.PartNumber, Title: s.Title, URL: s.URL,
			ListedAt: s.ListedAt, ListedApprox: s.ListedApprox,
			DelistedApprox: s.DelistedApprox,
			Prices:         make([]pricePoint, len(s.Prices)),
		}
		if !s.DelistedAt.IsZero() {
			d := s.DelistedAt
			sj.DelistedAt = &d
		}
		for i, p := range s.Prices {
			sj.Prices[i] = pricePoint{At: p.At, Cents: p.Cents}
		}
		out.Sales = append(out.Sales, sj)
	}
	return out
}

// groupContains 在标题与货号里找关键词。这里刻意不用正则:
// 搜索框是给人随手敲的,输入一个括号就报「不是合法正则」只会让人困惑。
func groupContains(g history.Group, text string) bool {
	for _, s := range g.Sales {
		if strings.Contains(strings.ToLower(s.Title), text) ||
			strings.Contains(strings.ToLower(s.PartNumber), text) {
			return true
		}
	}
	return false
}

func hasSpecFilter(q history.Query) bool {
	return len(q.Models) > 0 || len(q.Chips) > 0 || len(q.Memory) > 0 || len(q.Storage) > 0 ||
		q.MinMemoryGB > 0 || q.MinStorageGB > 0 || q.NanoTexture != nil
}

func flattenSales(groups []history.Group) []history.Sale {
	n := 0
	for _, g := range groups {
		n += len(g.Sales)
	}
	out := make([]history.Sale, 0, n)
	for _, g := range groups {
		out = append(out, g.Sales...)
	}
	return out
}

// collectCascadingOptions 按「机型 → 芯片 → 内存 → 存储」的层级做级联分面计数:
// 每一层只受上级条件约束、不受同层自身约束,这样选中 Mac Studio 后芯片与内存只剩
// Mac Studio 真实拥有的档位,同时仍可在同层内多选芯片或多选内存档位。
// 下级直接在上一级已收窄的售卖子集上调用 history.Select,避免重复扫描全量档案。
func collectCascadingOptions(sales []history.Sale, baseGroups []history.Group, scoped, query history.Query, fallbackCat string) (historyOptions, error) {
	selectFor := func(in []history.Sale, q history.Query) ([]history.Group, error) {
		f, err := q.Filter()
		if err != nil {
			return nil, err
		}
		gs, _ := history.Select(in, f)
		return gs, nil
	}

	allGroups := baseGroups
	if allGroups == nil {
		var err error
		allGroups, err = selectFor(sales, scoped)
		if err != nil {
			return emptyOptions(), err
		}
	}
	chipGroups := allGroups
	if len(query.Models) > 0 {
		q := scoped
		q.Models = query.Models
		var err error
		if chipGroups, err = selectFor(flattenSales(allGroups), q); err != nil {
			return emptyOptions(), err
		}
	}
	memGroups := chipGroups
	if len(query.Chips) > 0 {
		q := scoped
		q.Models = query.Models
		q.Chips = query.Chips
		var err error
		if memGroups, err = selectFor(flattenSales(chipGroups), q); err != nil {
			return emptyOptions(), err
		}
	}
	stoGroups := memGroups
	if len(query.Memory) > 0 || query.MinMemoryGB > 0 {
		q := scoped
		q.Models = query.Models
		q.Chips = query.Chips
		q.Memory = query.Memory
		q.MinMemoryGB = query.MinMemoryGB
		var err error
		if stoGroups, err = selectFor(flattenSales(memGroups), q); err != nil {
			return emptyOptions(), err
		}
	}

	// 按配置计数而不是按售卖次数:筛选项旁边的数字对应的是列表里会出现几行。
	models, modelCat := map[string]int{}, map[string]string{}
	chips, memory, storage := map[string]int{}, map[string]int{}, map[string]int{}
	for _, g := range allGroups {
		latest := g.Latest()
		m := latest.Dimensions[history.ModelDimension]
		bump(models, m)
		if m != "" && modelCat[m] == "" {
			modelCat[m] = latest.Category
		}
	}
	for _, g := range chipGroups {
		bump(chips, filter.ParseSpec(g.Latest().Title).Chip)
	}
	for _, g := range memGroups {
		bump(memory, g.Latest().Dimensions[apple.MemoryDimension])
	}
	for _, g := range stoGroups {
		bump(storage, g.Latest().Dimensions[apple.CapacityDimension])
	}

	catOf := func(m string) string {
		if c := modelCat[m]; c != "" {
			return c
		}
		return fallbackCat
	}
	modelOpts := make([]optionJSON, 0, len(models))
	for v, n := range models {
		modelOpts = append(modelOpts, optionJSON{
			Value: v,
			Label: catalog.SPU{Category: catOf(v), Model: v}.Label(),
			Count: n,
		})
	}
	sort.Slice(modelOpts, func(i, j int) bool {
		va, vb := modelOpts[i].Value, modelOpts[j].Value
		ra := catalog.SPU{Category: catOf(va), Model: va}.Rank()
		rb := catalog.SPU{Category: catOf(vb), Model: vb}.Rank()
		if ra != rb {
			return ra < rb
		}
		return naturalLess(va, vb)
	})

	chipOpts := sortedOptions(chips)
	// 芯片新的在前(M5 Pro 在 M4 前),与价格页一致。
	slices.Reverse(chipOpts)

	return historyOptions{
		Models:  modelOpts,
		Chips:   chipOpts,
		Memory:  sortedOptions(memory),
		Storage: sortedOptions(storage),
	}, nil
}

func emptyOptions() historyOptions {
	return historyOptions{Models: []optionJSON{}, Chips: []optionJSON{}, Memory: []optionJSON{}, Storage: []optionJSON{}}
}

func bump(m map[string]int, v string) {
	if v != "" {
		m[v]++
	}
}

// sortedOptions 按容量大小而不是字典序排列:字典序会把 128gb 排在 16gb 前面。
func sortedOptions(m map[string]int) []optionJSON {
	out := make([]optionJSON, 0, len(m))
	for v, n := range m {
		out = append(out, optionJSON{Value: v, Count: n})
	}
	sort.Slice(out, func(i, j int) bool { return lessValue(out[i].Value, out[j].Value) })
	return out
}

// lessValue 让 "16gb" < "128gb" < "1tb",其余按自然序比较("M4 Pro" < "M10")。
func lessValue(a, b string) bool {
	ca, oka := capacityBytes(a)
	cb, okb := capacityBytes(b)
	if oka && okb && ca != cb {
		return ca < cb
	}
	return naturalLess(a, b)
}

func capacityBytes(v string) (float64, bool) {
	v = strings.ToLower(strings.TrimSpace(v))
	for unit, mul := range map[string]float64{"gb": 1, "tb": 1024} {
		if n, ok := strings.CutSuffix(v, unit); ok {
			f, err := strconv.ParseFloat(n, 64)
			return f * mul, err == nil
		}
	}
	return 0, false
}

// naturalLess 按「数字段按数值、其余按字符」比较。
func naturalLess(a, b string) bool {
	for a != "" && b != "" {
		da, db := leadingDigits(a), leadingDigits(b)
		if da != "" && db != "" {
			na, _ := strconv.Atoi(da)
			nb, _ := strconv.Atoi(db)
			if na != nb {
				return na < nb
			}
			a, b = a[len(da):], b[len(db):]
			continue
		}
		if a[0] != b[0] {
			return a[0] < b[0]
		}
		a, b = a[1:], b[1:]
	}
	return len(a) < len(b)
}

func leadingDigits(s string) string {
	i := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	return s[:i]
}

func splitParam(v string) []string {
	var out []string
	for p := range strings.SplitSeq(v, ",") {
		if p = strings.TrimSpace(p); p != "" && !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	return out
}
