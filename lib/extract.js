// Pure text heuristics: entities, cues, facts, mood, titles, redaction.
// No DSH imports so this module is unit-testable under plain node.

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff]/u

const TIME_WORDS = [
  '今天', '昨天', '前天', '明天', '后天', '今晚', '昨晚', '今早',
  '上周', '这周', '本周', '下周', '周末', '周一', '周二', '周三', '周四', '周五', '周六', '周日',
  '星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日', '星期天',
  '上个月', '这个月', '下个月', '去年', '今年', '明年', '上回', '上次', '这回', '这次',
  '春节', '中秋', '国庆', '元旦', '端午', '清明', '除夕', '生日',
  '早上', '上午', '中午', '下午', '傍晚', '晚上', '凌晨', '半夜', '前阵子', '前几天',
]

const TIME_PATTERNS = [
  /\d{4}\s*年\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*[日号])?/g,
  /\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g,
  /\d{1,2}\s*[点时](?:\s*(?:半|\d{1,2}\s*分))?/g,
]

const PLACE_SUFFIX = [
  '市', '区', '县', '镇', '村', '路', '街', '大道', '公园', '广场', '商场', '超市',
  '店', '馆', '楼', '站', '机场', '医院', '学校', '大学', '学院', '公司', '工厂',
  '山', '湖', '河', '海', '塔', '寺', '庙', '桥', '岛', '村', '园', '城',
]

const PLACE_SUFFIX_SORTED = [...PLACE_SUFFIX].sort((a, b) => b.length - a.length)
const PLACE_SUFFIX_RE = new RegExp(PLACE_SUFFIX_SORTED.join('|'), 'g')
const PLACE_JUNK_LEAD = new Set(
  '的了在去回到从和跟我你他她它们个这是有都也就还就与及至往向对给把被得着过期这那那个们呀啊吧呢吗'.split(''),
)

const PLACE_LEAD = [
  '我们', '我家', '我家在', '我家住', '我住在', '我在', '我从', '我去', '我到', '我回',
  '住在', '家在', '去了', '去过', '来到', '到达', '位于', '在那', '在这',
  '记得', '那次', '那次去', '上次', '这次', '再去', '回到', '跑到', '到了',
  '我们', '家', '我', '在', '去', '到', '回', '从', '和', '跟', '是', '了', '的', '那个', '这个',
]

const NAME_PATTERNS = [
  /我(?:叫|的名字是|名字叫|昵称是)\s*([^\s，。！？、,.!?]{1,12})/g,
  /(?:叫我|称呼我)\s*([^\s，。！？、,.!?]{1,12})/g,
]

const RELATION_PATTERNS = [
  /我(?:的|和|跟|与)?(?:朋友|同学|同事|室友|老婆|老公|女朋友|男朋友|妈妈|爸爸|母亲|父亲|儿子|女儿|弟弟|妹妹|哥哥|姐姐)([\u4e00-\u9fff]{1,4})/g,
]

const NAME_JUNK = new Set('去了说在和的是要想让给把被到回来都也就还又很太我你他她它们个吧呢啊'.split(''))

function cleanName(value) {
  let out = value
  while (out.length > 1 && NAME_JUNK.has(out[out.length - 1])) out = out.slice(0, -1)
  return out
}

const OBJECT_PATTERNS = [
  /我的([\u4e00-\u9fffA-Za-z0-9]{1,10})/g,
  /那(?:台|个|只|本|辆|部|把|张|条|件)([\u4e00-\u9fffA-Za-z0-9]{1,10})/g,
]

const VAGUE_WORDS = ['那个', '那次', '那个事', '那件事', '上次', '之前', '以前', '还记得', '记不记得', '你还记得', '我们聊过', '你说过', '曾经']

const STOP_TOKENS = new Set([
  '我们', '你们', '他们', '什么', '怎么', '为什么', '这个', '那个', '这些', '那些', '现在', '时候',
  '一个', '一下', '可以', '没有', '就是', '还是', '但是', '因为', '所以', '如果', '然后', '已经',
  '自己', '知道', '觉得', '真的', '非常', '特别', '有点', '一点', '这样', '那样', '这里', '那里',
])

const STOP_CHARS = new Set('的了是在我你他她它们这那就都也还和与不没很太会要说可以到对给让把被从而且但如果因为虽然然后一个上下里后前中时后呢吧啊嘛哦嗯呀着过'.split(''))

const MOOD_LOW = ['难过', '伤心', 'emo', '烦', '好累', '累死', '不想', '哭', '郁闷', '焦虑', '压力', '失眠', '孤独', '委屈', '难受', '崩溃', '丧', '想哭', '心疼']
const MOOD_HIGH = ['开心', '高兴', '哈哈', '太好了', '兴奋', '幸福', '爽', '好耶', '棒', '快乐']

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:Bearer|token|password|passwd|secret)\s*[:=]?\s*[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9_-]{40,}\b/g,
]

function uniq(list) {
  return [...new Set(list.filter(Boolean))]
}

/** Strip zero-width characters and collapse runs of whitespace. */
export function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\u200b|\u200c|\u200d|\ufeff/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Best-effort redaction so archived text cannot persist obvious credentials. */
export function redact(text) {
  if (!text) return ''
  let out = text
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[已脱敏]')
  return out
}

export function splitSentences(text) {
  if (!text) return []
  return text
    .split(/(?<=[。！？!?；;])|\n+/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/** Short, one-line title used by the cold index and memory cards. */
export function makeTitle(text, maxLength = 42) {
  const first = splitSentences(cleanText(text))[0] ?? ''
  const flat = first.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxLength) return flat
  return `${flat.slice(0, maxLength - 1)}…`
}

function stripPlaceLead(candidate) {
  let value = candidate
  let changed = true
  while (changed && value.length > 3) {
    changed = false
    for (const lead of PLACE_LEAD) {
      if (value.startsWith(lead) && value.length - lead.length > 2) {
        value = value.slice(lead.length)
        changed = true
        break
      }
    }
  }
  return value
}

/** Grab a window before each place suffix, then peel off leading verbs/particles. */
function extractPlaces(raw) {
  const out = []
  for (const match of raw.matchAll(PLACE_SUFFIX_RE)) {
    const suffix = match[0]
    const end = match.index + suffix.length
    const start = Math.max(0, match.index - 4)
    let value = stripPlaceLead(raw.slice(start, end))
    while (value.length > suffix.length + 1 && PLACE_JUNK_LEAD.has(value[0])) value = value.slice(1)
    if (value.length >= 2 && value.length <= 10 && !PLACE_JUNK_LEAD.has(value[0])) out.push(value)
  }
  return uniq(out)
}

export function cjkBigrams(text) {
  const raw = cleanText(text)
  const out = []
  const runs = raw.match(/[\u4e00-\u9fff]+/g) ?? []
  for (const run of runs) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const pair = run.slice(i, i + 2)
      if (STOP_TOKENS.has(pair)) continue
      if (STOP_CHARS.has(pair[0]) || STOP_CHARS.has(pair[1])) continue
      out.push(pair)
    }
  }
  const words = raw.match(/[A-Za-z][A-Za-z0-9_+.-]{1,}/g) ?? []
  for (const word of words) out.push(word.toLowerCase())
  return out
}

/** Frequency ranking of content terms, used as the entry's fallback topics. */
export function topTerms(text, limit = 4) {
  const counts = new Map()
  for (const term of cjkBigrams(text)) counts.set(term, (counts.get(term) ?? 0) + 1)
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([term]) => term)
}

export function extractEntities(text) {
  const entities = { people: [], places: [], times: [], objects: [] }
  const raw = cleanText(text)
  if (!raw) return entities

  for (const word of TIME_WORDS) {
    if (raw.includes(word)) entities.times.push(word)
  }
  for (const pattern of TIME_PATTERNS) {
    const found = raw.match(pattern)
    if (found) entities.times.push(...found.map((value) => value.replace(/\s+/g, '')))
  }

  entities.places.push(...extractPlaces(raw))

  for (const pattern of NAME_PATTERNS) {
    for (const match of raw.matchAll(pattern)) {
      const value = match[1].replace(/(呀|啊|吧|呢|哦|啦|了|哈)$/u, '')
      if (value.length >= 1 && value.length <= 12) entities.people.push(value)
    }
  }
  for (const pattern of RELATION_PATTERNS) {
    for (const match of raw.matchAll(pattern)) {
      const value = cleanName(match[1])
      if (value.length >= 1 && value.length <= 3) entities.people.push(value)
    }
  }
  for (const match of raw.matchAll(/@([\w\u4e00-\u9fff-]{1,16})/g)) entities.people.push(match[1])

  for (const pattern of OBJECT_PATTERNS) {
    for (const match of raw.matchAll(pattern)) {
      const value = match[1].replace(/(呀|啊|吧|呢|哦|啦|了|吗|嘛|哈)$/u, '')
      if (value.length >= 1) entities.objects.push(value)
    }
  }

  return {
    people: uniq(entities.people).slice(0, 6),
    places: uniq(entities.places).slice(0, 6),
    times: uniq(entities.times).slice(0, 6),
    objects: uniq(entities.objects).slice(0, 6),
  }
}

export function hasEntities(entities) {
  return Boolean(entities && (entities.people.length || entities.places.length || entities.objects.length))
}

const CONCRETE_TIMES = new Set(['今天', '昨天', '前天', '明天', '后天', '今年', '去年', '明年', '春节', '中秋', '国庆', '元旦', '端午', '清明', '除夕', '生日'])

const GENERIC_OBJECTS = new Set(['事', '事情', '东西', '时候', '问题', '次', '地方', '人', '话', '那个', '这个'])

/**
 * Cue extraction for cold recall. Recall is user-cue driven: only explicit
 * places, people, objects and concrete time anchors count as cues. Words like
 * 上次 / 之前 are reminders, not cues — they need the user to clarify.
 */
export function extractCues(text, aliases = []) {
  const raw = cleanText(text)
  const entities = extractEntities(raw)
  const terms = topTerms(raw, 6)
  const aliasHits = []
  for (const alias of aliases) {
    const token = typeof alias === 'string' ? alias.trim() : ''
    if (token && raw.includes(token)) aliasHits.push(token)
  }
  const concreteTimes = (entities.times ?? []).filter((time) => /\d/.test(time) || CONCRETE_TIMES.has(time))
  const concreteObjects = (entities.objects ?? []).filter((object) => !GENERIC_OBJECTS.has(object) && object.length >= 2)
  const explicit =
    Boolean(entities.people.length || entities.places.length || concreteObjects.length) || concreteTimes.length > 0 || aliasHits.length > 0
  const vagueHint = VAGUE_WORDS.some((word) => raw.includes(word))
  return {
    entities,
    concreteTimes,
    terms,
    aliases: aliasHits,
    vague: vagueHint && !explicit,
    explicit,
  }
}

const FACT_RULES = [
  { kind: '名字', label: '名字', pattern: /我(?:叫|的名字是|名字叫|昵称是)\s*([^\s，。！？、,.!?]{1,12})/g },
  { kind: '住处', label: '住处', pattern: /(?:住在|家在|家住)([^\s，。！？、,.!?]{1,16})/g },
  { kind: '工作', label: '工作', pattern: /我在([^\s，。！？、,.!?]{1,16}?)(?:工作|上班|读书|上学|实习)/g },
  { kind: '喜欢', label: '喜欢', pattern: /我(?:很|最|特别|超)?喜欢([^\s，。！？、,.!?]{1,20})/g },
  { kind: '不喜欢', label: '不喜欢', pattern: /我(?:很|最|特别)?(?:讨厌|不喜欢|受不了)([^\s，。！？、,.!?]{1,20})/g },
  { kind: '宠物', label: '宠物', pattern: /我(?:养了|养着|有一只|有只)([^\s，。！？、,.!?]{1,12})/g },
  { kind: '生日', label: '生日', pattern: /我(?:的)?生日(?:是|在)?\s*([^\s，。！？、,.!?]{1,16})/g },
  { kind: '年龄', label: '年龄', pattern: /我(?:今年)?(\d{1,3})\s*岁/g },
]

/** Stable user facts, phrased as compact "label：value" lines. */
export function extractFacts(text) {
  const raw = cleanText(text)
  if (!raw) return []
  const out = []
  for (const rule of FACT_RULES) {
    for (const match of raw.matchAll(rule.pattern)) {
      const value = match[1].trim().replace(/(呀|啊|吧|呢|哦|啦|了|哈)$/u, '')
      if (value.length < 1 || value.length > 20) continue
      out.push({ kind: rule.kind, text: `${rule.label}：${value}` })
    }
  }
  return out.slice(0, 4)
}

export function moodOf(text) {
  const raw = cleanText(text)
  if (!raw) return undefined
  if (MOOD_LOW.some((word) => raw.includes(word))) return 'low'
  if (MOOD_HIGH.some((word) => raw.includes(word))) return 'high'
  return undefined
}

/** Sentences that look like unfinished business / open loops. */
export function openThreadsOf(text) {
  const out = []
  for (const sentence of splitSentences(text)) {
    if (sentence.length < 6 || sentence.length > 80) continue
    if (/[？?]|还没|没做|回头|下次|待会|明天再|之后再|记得提醒|别忘/u.test(sentence)) out.push(sentence.trim())
  }
  return out.slice(0, 3)
}

export function userAssertions(text) {
  return splitSentences(text).filter((sentence) => /^我|我(?:的|叫|住|在|喜欢|讨厌|养|今年|生日)/u.test(sentence)).slice(0, 3)
}

export { CJK_CHAR }
