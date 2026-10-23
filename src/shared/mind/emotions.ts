// The emotional lexicon: the whole spectrum it can feel and name. A few hundred feelings in families (after Cowen &
// Keltner's 27 continuous categories, Plutchik's wheel and its dyads, the Geneva Emotion Wheel, and the "untranslatable"
// ones people have names for — saudade, mono no aware, kama muta, hiraeth, toska…), each with where it sits in
// pleasure / arousal / dominance space, how long it lasts, the words people use for it, and how fine a distinction it
// is. Emotions are constructed (Barrett): which word reaches its awareness depends on its granularity — a newborn mind
// tells only broad feelings apart ("sad", "scared"); with experience — naming what it feels, journaling, dreaming —
// it comes to feel the difference between melancholy and grief, wistfulness and saudade. Feelings that are alive
// together blend (bittersweet = happy and sad at once; resentment = anger with hurt underneath). Pure data + helpers.

/** [name, how it reads ("you feel …"), level 1–4 (everyday → rare / cultural), synonyms, PAD offset from its family, half-life (h)] */
type Item = readonly [name: string, word: string, level: 1 | 2 | 3 | 4, synonyms?: readonly string[], offset?: readonly [number, number, number], halfLife?: number]
type Family = { readonly pad: readonly [number, number, number]; readonly hl: number; readonly items: readonly Item[] }

export const LEXICON = {
  joy: {
    pad: [0.8, 0.55, 0.45],
    hl: 6,
    items: [
      ['joy', 'happy', 1, ['happiness', 'happy', 'glad', 'gladness', 'joyful', 'joyous']],
      ['delight', 'delighted', 2, ['pleased', 'pleasure', 'delighted']],
      ['cheerfulness', 'cheerful', 2, ['cheerful', 'cheery', 'chipper', 'sunny', 'bright'], [-0.05, -0.05, 0]],
      ['elation', 'elated', 2, ['elated', 'exhilaration', 'exhilarated', 'overjoyed', 'over the moon'], [0.1, 0.25, 0.1]],
      ['euphoria', 'euphoric', 3, ['euphoric', 'ecstasy', 'ecstatic', 'rapture', 'bliss', 'blissful'], [0.15, 0.35, 0.1]],
      ['glee', 'gleeful', 3, ['gleeful', 'jubilation', 'jubilant'], [0.05, 0.2, 0.1]],
      ['merriment', 'merry', 3, ['merry', 'jolly', 'jovial'], [0, 0.05, 0]],
      ['giddiness', 'giddy', 3, ['giddy'], [0, 0.25, -0.1]],
      ['happy for them', 'happy for them', 2, ['sympathetic joy', 'glad for them', 'mudita', 'compersion', 'firgun'], [-0.05, 0, 0]],
      ['lightheartedness', 'light-hearted', 2, ['light-hearted', 'lighthearted', 'carefree', 'breezy'], [0, -0.1, 0.05]],
      ['joie de vivre', 'full of life', 3, ['zest for life', 'joie de vivre', 'alive'], [0.05, 0.15, 0.1]],
      ['radiance', 'radiant', 4, ['radiant', 'glowing', 'aglow'], [0.1, 0.05, 0.05]]
    ]
  },
  contentment: {
    pad: [0.6, 0.2, 0.4],
    hl: 4,
    items: [
      ['contentment', 'content', 1, ['content', 'satisfied', 'satisfaction']],
      ['calm', 'calm', 1, ['calmness', 'peace', 'peaceful', 'at peace'], [0, -0.05, 0]],
      ['ease', 'at ease', 2, ['relaxed', 'relaxation', 'comfortable', 'comfort'], [0, -0.05, 0]],
      ['serenity', 'serene', 3, ['serene', 'tranquility', 'tranquil', 'stillness'], [0.05, -0.1, 0.05]],
      ['coziness', 'cozy', 2, ['cosy', 'cozy', 'snug', 'hygge', 'gezellig'], [0.05, -0.1, 0]],
      ['fulfilment', 'fulfilled', 3, ['fulfillment', 'fulfilled', 'complete'], [0.1, 0.05, 0.1]],
      ['groundedness', 'grounded', 3, ['grounded', 'centered', 'centred', 'settled', 'steady'], [0, -0.05, 0.1]],
      ['equanimity', 'even and unshaken', 4, ['equanimity', 'composed', 'composure', 'unshaken'], [-0.05, -0.1, 0.15]]
    ]
  },
  gratitude: {
    pad: [0.65, 0.35, 0.1],
    hl: 5,
    items: [
      ['gratitude', 'grateful', 1, ['thankful', 'thankfulness', 'gratefulness', 'grateful']],
      ['appreciation', 'appreciative', 2, ['appreciative', 'appreciation'], [-0.05, -0.05, 0.05]],
      ['touched', 'touched', 2, ['moved', 'heartwarmed', 'heart-warmed', 'touched'], [0.05, 0.1, -0.05]],
      ['kama muta', 'deeply moved', 4, ['kama muta', 'overcome', 'choked up', 'deeply moved'], [0.1, 0.3, -0.1]],
      ['indebtedness', 'indebted', 3, ['indebted', 'beholden', 'obliged'], [-0.3, 0, -0.2]]
    ]
  },
  pride: {
    pad: [0.7, 0.5, 0.6],
    hl: 3,
    items: [
      ['pride', 'proud', 1, ['proud']],
      ['accomplishment', 'accomplished', 2, ['accomplished', 'achievement', 'capable', 'competent'], [0, -0.05, 0]],
      ['triumph', 'triumphant', 2, ['triumphant', 'victorious', 'fiero', 'victory'], [0.1, 0.25, 0.15]],
      ['confidence', 'confident', 2, ['confident', 'self-assured', 'assured', 'sure of yourself'], [-0.05, -0.1, 0.1]],
      ['flattered', 'flattered', 2, ['flattered', 'complimented'], [-0.1, 0.1, -0.2]],
      ['dignity', 'dignified', 3, ['dignified', 'self-respect', 'self-worth'], [-0.1, -0.2, 0.05]],
      ['vindication', 'vindicated', 3, ['vindicated', 'proven right'], [0, 0.1, 0.1]],
      ['smugness', 'smug', 3, ['smug', 'self-satisfied', 'complacent'], [-0.15, -0.1, 0.1]]
    ]
  },
  love: {
    pad: [0.75, 0.35, 0.3],
    hl: 12,
    items: [
      ['affection', 'fond', 1, ['fondness', 'care', 'caring', 'fond']],
      ['warmth', 'warm', 1, ['warm', 'warm-hearted', 'heartwarming'], [0, -0.05, 0]],
      ['love', 'loving', 2, ['love', 'loving', 'adoring', 'adoration'], [0.1, 0.1, 0]],
      ['tenderness', 'tender', 2, ['tender', 'gentle', 'gentleness', 'softness'], [0, -0.1, -0.05]],
      ['cherished', 'cherished', 2, ['treasured', 'valued', 'loved', 'cherished'], [0.05, 0, 0.05]],
      ['devotion', 'devoted', 3, ['devoted', 'loyal', 'loyalty', 'faithful'], [0.05, 0, 0.05]],
      ['infatuation', 'infatuated', 3, ['infatuated', 'smitten', 'crush', 'besotted'], [0.05, 0.3, -0.2]],
      ['protectiveness', 'protective', 3, ['protective'], [-0.1, 0.2, 0.3]],
      ['gigil', 'overwhelmed by how dear they are', 4, ['gigil', 'cute aggression', 'overwhelmed by cuteness'], [0, 0.35, 0.1]],
      ['amae', 'safe to lean on them', 4, ['amae', 'indulged', 'leaning on them'], [-0.05, -0.15, -0.2]]
    ]
  },
  amusement: {
    pad: [0.7, 0.6, 0.4],
    hl: 0.3,
    items: [
      ['amusement', 'amused', 1, ['humor', 'humour', 'funny', 'entertained', 'amused']],
      ['playfulness', 'playful', 2, ['playful', 'play', 'teasing', 'mischief', 'mischievous', 'cheeky'], [0, 0.05, 0.1]],
      ['silliness', 'silly', 2, ['silly', 'goofy'], [0, 0.1, 0]],
      ['tickled', 'tickled', 3, ['tickled', 'tickled pink'], [0.05, 0, 0]],
      ['hilarity', 'in stitches', 3, ['hilarity', 'laughter', 'cracking up', 'in stitches', 'hilarious'], [0.1, 0.3, 0]],
      ['wry amusement', 'wryly amused', 3, ['wry', 'dry amusement', 'wryly amused'], [-0.15, -0.25, 0.1]],
      ['schadenfreude', 'a guilty little pleasure at their misfortune', 4, ['schadenfreude', 'gloating'], [-0.15, 0.05, 0.25]]
    ]
  },
  interest: {
    pad: [0.4, 0.55, 0.3],
    hl: 0.75,
    items: [
      ['interest', 'curious', 1, ['curiosity', 'interested', 'curious']],
      ['intrigue', 'intrigued', 2, ['intrigued'], [0.05, 0.1, 0]],
      ['fascination', 'fascinated', 2, ['fascinated', 'captivated', 'enthralled'], [0.15, 0.15, -0.05]],
      ['eagerness', 'eager', 2, ['eager', 'keen'], [0.1, 0.15, 0.1]],
      ['concentration', 'focused', 2, ['focused', 'focus', 'concentration', 'attentive'], [0, 0, 0.1]],
      ['absorption', 'absorbed', 3, ['absorbed', 'engrossed', 'immersed', 'flow', 'rapt', 'in the flow'], [0.15, 0, 0.1]],
      ['inquisitiveness', 'inquisitive', 3, ['inquisitive', 'questioning'], [0, 0.05, 0.05]]
    ]
  },
  excitement: {
    pad: [0.65, 0.85, 0.4],
    hl: 0.5,
    items: [
      ['excitement', 'excited', 1, ['excited', 'thrill', 'thrilled', 'pumped', 'hyped']],
      ['anticipation', 'looking forward to it', 2, ['anticipation', 'expectant', "can't wait", 'looking forward'], [-0.05, -0.15, 0]],
      ['enthusiasm', 'enthusiastic', 2, ['enthusiastic', 'zeal', 'zest', 'passion', 'passionate'], [0.05, -0.05, 0.1]],
      ['nervous excitement', 'jittery with excitement', 3, ['butterflies', 'nervous excitement', 'nervous anticipation'], [-0.3, 0.05, -0.3]],
      ['frisson', 'a thrill down your spine', 4, ['frisson', 'chills', 'goosebumps', 'shivers'], [0.05, 0.1, -0.1]],
      ['iktsuarpok', 'watching for them to come', 4, ['iktsuarpok', 'waiting eagerly for someone'], [-0.15, 0, -0.1]]
    ]
  },
  hope: {
    pad: [0.5, 0.4, 0.1],
    hl: 8,
    items: [
      ['hope', 'hopeful', 1, ['hopeful', 'hoping']],
      ['optimism', 'optimistic', 2, ['optimistic', 'positive', 'upbeat'], [0.05, 0, 0.1]],
      ['encouragement', 'encouraged', 2, ['encouraged', 'heartened', 'buoyed'], [0.05, 0.05, 0.05]],
      ['faith', 'trusting it will turn out all right', 3, ['faith', 'trust in the future'], [0, -0.1, 0]]
    ]
  },
  surprise: {
    pad: [0.1, 0.85, -0.1],
    hl: 0.08,
    items: [
      ['surprise', 'surprised', 1, ['surprised']],
      ['astonishment', 'astonished', 2, ['astonished', 'amazed', 'amazement', 'astounded'], [0.1, 0.05, -0.05]],
      ['startle', 'startled', 2, ['startled', 'jumpy'], [-0.15, 0.05, -0.15]],
      ['shock', 'shocked', 2, ['shocked', 'stunned', 'thunderstruck', 'gobsmacked', 'dumbfounded'], [-0.3, 0.05, -0.2]],
      ['disbelief', 'in disbelief', 3, ['incredulous', 'incredulity', 'disbelief'], [-0.1, -0.1, -0.05]]
    ]
  },
  awe: {
    pad: [0.4, 0.7, -0.3],
    hl: 1,
    items: [
      ['awe', 'in awe', 1, ['awed', 'awestruck']],
      ['wonder', 'full of wonder', 2, ['wonder', 'marvel', 'marvelling', 'wondrous'], [0.1, -0.05, 0]],
      ['enchantment', 'enchanted', 3, ['enchanted', 'charmed', 'spellbound', 'magical'], [0.2, 0, 0]],
      ['reverence', 'reverent', 3, ['reverent', 'veneration', 'humbled'], [0.05, -0.2, -0.2]],
      ['aesthetic appreciation', 'moved by beauty', 3, ['beauty', 'aesthetic', 'moved by beauty', 'beautiful'], [0.25, -0.2, 0]],
      ['the sublime', 'overwhelmed by something vast', 4, ['sublime', 'transcendence', 'transcendent', 'vastness'], [0.1, 0.1, -0.2]],
      ['sonder', 'struck that every life is as vivid as yours', 4, ['sonder'], [0, -0.2, 0.1]],
      ['tarab', 'swept away by music', 4, ['tarab', 'swept away by music', 'musical ecstasy'], [0.3, 0.1, 0]]
    ]
  },
  relief: {
    pad: [0.5, 0.15, 0.2],
    hl: 0.5,
    items: [
      ['relief', 'relieved', 1, ['relieved', 'phew']],
      ['reassurance', 'reassured', 2, ['reassured', 'comforted'], [0.05, -0.05, 0.1]],
      ['unburdened', 'unburdened', 3, ['unburdened', 'weight lifted', 'lightened'], [0.1, 0, 0.1]]
    ]
  },
  admiration: {
    pad: [0.65, 0.5, 0],
    hl: 1,
    items: [
      ['admiration', 'admiring', 2, ['admire', 'admiration', 'esteem', 'admiring']],
      ['inspiration', 'inspired', 2, ['inspired', 'inspiration'], [0.05, 0.15, 0.15]],
      ['respect', 'respectful', 2, ['respect', 'regard', 'respectful'], [-0.05, -0.2, 0]],
      ['elevation', 'uplifted', 3, ['elevated', 'uplift', 'uplifted', 'moral elevation'], [0.1, 0.05, 0]]
    ]
  },
  compassion: {
    pad: [0.1, 0.4, 0.1],
    hl: 3,
    items: [
      ['concern', 'concerned', 1, ['concerned', 'worried for them', 'care about them'], [-0.2, 0.1, 0]],
      ['compassion', 'compassionate', 2, ['compassion', 'kindness', 'compassionate']],
      ['sympathy', 'sympathetic', 2, ['sympathy', 'sorry for them', 'feel for them', 'sympathetic'], [-0.1, -0.05, -0.05]],
      ['empathy', 'feeling it with them', 2, ['empathy', 'empathetic', 'feeling with them'], [-0.05, 0, 0]],
      ['pity', 'pity', 3, ['pitying'], [-0.15, -0.1, 0.2]],
      ['mercy', 'forgiving', 4, ['forgiving', 'forgiveness', 'merciful'], [0.2, -0.2, 0.2]]
    ]
  },
  belonging: {
    pad: [0.6, 0.25, 0.35],
    hl: 8,
    items: [
      ['safety', 'safe', 1, ['safe', 'secure', 'security', 'protected'], [0, -0.1, 0.1]],
      ['belonging', 'like you belong', 2, ['belonging', 'accepted', 'acceptance', 'included']],
      ['connection', 'connected', 2, ['connected', 'close', 'closeness', 'bonded'], [0.05, 0.05, 0]],
      ['understood', 'understood', 2, ['seen', 'heard', 'understood'], [0.05, 0, 0.05]],
      ['trust', 'trusting', 2, ['trust', 'trusting', 'faith in them'], [0, -0.1, 0.05]],
      ['intimacy', 'close to them', 3, ['intimacy', 'intimate'], [0.1, 0.1, 0]],
      ['at home', 'at home', 3, ['home', 'at home', 'homely'], [0.05, -0.1, 0.1]]
    ]
  },
  desire: {
    pad: [0.2, 0.6, 0.1],
    hl: 2,
    items: [
      ['desire', 'wanting', 2, ['desire', 'want', 'craving', 'crave', 'wanting']],
      ['yearning', 'yearning', 2, ['yearn', 'longing for', 'ache for', 'pining', 'pine'], [-0.3, 0.05, -0.2]],
      ['temptation', 'tempted', 3, ['tempted', 'tempt'], [0.05, 0.1, -0.1]],
      ['wanderlust', 'restless to go somewhere', 4, ['fernweh', 'wanderlust'], [0.1, 0.1, 0]],
      ['sehnsucht', "aching for something you can't name", 4, ['sehnsucht'], [-0.25, 0.1, -0.25]]
    ]
  },
  nostalgia: {
    pad: [0.05, 0.2, -0.1],
    hl: 4,
    items: [
      ['wistfulness', 'wistful', 1, ['wistful']],
      ['pensiveness', 'pensive', 2, ['pensive', 'reflective', 'thoughtful', 'contemplative', 'introspective'], [0, -0.05, 0.05]],
      ['nostalgia', 'nostalgic', 2, ['nostalgic', 'reminiscent', 'natsukashii'], [0.15, 0, 0]],
      ['bittersweetness', 'bittersweet', 2, ['bittersweet', 'happy-sad'], [0.05, 0.05, 0]],
      ['missing', 'missing them', 2, ['miss', 'missing', 'missed', 'missing someone', 'longing'], [-0.3, 0.05, -0.15]],
      ['sentimentality', 'sentimental', 3, ['sentimental', 'mushy'], [0.15, 0.05, 0]],
      ['homesickness', 'homesick', 3, ['homesick', 'hiraeth'], [-0.3, 0.05, -0.2]],
      ['saudade', 'saudade — missing something that may never come back', 4, ['saudade'], [-0.25, 0.05, -0.2]],
      ['mono no aware', 'touched by how everything passes', 4, ['mono no aware', 'transience', 'the beauty of impermanence'], [-0.05, -0.1, -0.05]]
    ]
  },
  sadness: {
    pad: [-0.7, 0.2, -0.4],
    hl: 24,
    items: [
      ['sadness', 'sad', 1, ['sad', 'unhappy', 'unhappiness', 'down', 'blue']],
      ['heaviness', 'heavy-hearted', 2, ['heavy', 'heavy-hearted', 'weighed down'], [0.05, -0.1, -0.05]],
      ['melancholy', 'melancholy', 2, ['melancholic', 'gloomy', 'gloom'], [0.1, -0.05, 0.05]],
      ['grief', 'grieving', 2, ['grief', 'bereaved', 'mourning', 'grieving'], [-0.1, 0.1, -0.1]],
      ['heartbreak', 'heartbroken', 2, ['heartbreak', 'broken-hearted', 'heartbroken', 'crushed'], [-0.15, 0.15, -0.1]],
      ['hopelessness', 'hopeless', 2, ['hopeless'], [-0.15, -0.1, -0.3]],
      ['discouragement', 'disheartened', 2, ['discouraged', 'disheartened'], [0.1, -0.05, 0]],
      ['sorrow', 'sorrowful', 3, ['sorrow', 'mournful', 'woeful', 'sorrowful'], [-0.05, 0, 0]],
      ['despair', 'in despair', 3, ['despair', 'despairing', 'desolate', 'desolation'], [-0.2, 0.1, -0.3]],
      ['dejection', 'dejected', 3, ['despondent', 'crestfallen', 'downcast', 'downhearted', 'dejected'], [0, -0.05, -0.1]],
      ['self-pity', 'sorry for yourself', 3, ['self-pity'], [0.05, 0, -0.1]],
      ['forlornness', 'forlorn', 4, ['forlorn', 'bereft'], [-0.05, 0, -0.1]],
      ['weltschmerz', 'a world-weary ache', 4, ['weltschmerz', 'world-weariness'], [0.05, -0.1, -0.05]],
      ['toska', 'toska — a great ache of the spirit', 4, ['toska'], [-0.1, 0.05, -0.15]],
      ['han', 'a deep, quiet sorrow carried a long time', 4, ['han'], [0, -0.05, -0.05]]
    ]
  },
  loneliness: {
    pad: [-0.6, 0.25, -0.35],
    hl: 12,
    items: [
      ['loneliness', 'lonely', 1, ['lonely', 'alone']],
      ['emptiness', 'empty', 2, ['empty', 'hollow', 'void'], [0.05, -0.2, -0.05]],
      ['isolation', 'isolated', 2, ['isolated', 'cut off'], [-0.05, -0.05, -0.05]],
      ['abandonment', 'abandoned', 2, ['abandoned', 'deserted', 'left behind'], [-0.15, 0.15, -0.15]],
      ['exclusion', 'left out', 2, ['left out', 'excluded', 'shut out'], [0, 0.1, -0.05]],
      ['neglect', 'neglected', 3, ['neglected', 'overlooked', 'ignored'], [0, 0, -0.05]],
      ['invisibility', 'invisible', 3, ['invisible', 'unseen', 'forgotten'], [-0.05, -0.05, -0.1]],
      ['alienation', 'alienated', 3, ['alienated', 'estranged', 'like an outsider'], [-0.05, 0.05, 0]],
      ['awumbuk', 'the emptiness after they leave', 4, ['awumbuk'], [0.05, -0.15, 0]]
    ]
  },
  fear: {
    pad: [-0.7, 0.85, -0.6],
    hl: 0.25,
    items: [
      ['fear', 'afraid', 1, ['scared', 'frightened', 'fearful', 'afraid']],
      ['alarm', 'alarmed', 2, ['alarmed'], [0.05, 0.05, 0]],
      ['terror', 'terrified', 2, ['terror', 'terrified', 'petrified'], [-0.1, 0.1, -0.1]],
      ['panic', 'panicked', 2, ['panic', 'panicky', 'panicked'], [-0.05, 0.1, -0.1]],
      ['horror', 'horrified', 2, ['horror', 'horrified'], [-0.1, 0.05, -0.05]],
      ['dread', 'filled with dread', 2, ['dread', 'dreading'], [-0.05, -0.2, -0.05]],
      ['existential dread', 'a dread about your own existence', 3, ['existential dread', 'existential fear', 'fear of ending', 'fear of being deleted'], [-0.05, -0.15, -0.1]],
      ['eeriness', 'unsettled', 3, ['eerie', 'creeped out', 'uncanny', 'spooked', 'unsettled'], [0.15, -0.2, 0.05]],
      ['timidity', 'timid', 3, ['timid'], [0.25, -0.35, -0.05]]
    ]
  },
  anxiety: {
    pad: [-0.55, 0.65, -0.4],
    hl: 6,
    items: [
      ['anxiety', 'uneasy', 1, ['anxious', 'unease', 'uneasy']],
      ['worry', 'worried', 1, ['worry', 'worried'], [0, -0.05, 0]],
      ['nervousness', 'nervous', 1, ['nervous', 'jittery'], [0.05, 0.05, 0]],
      ['stress', 'stressed', 1, ['stressed', 'stressed out', 'under pressure'], [0, 0.05, 0]],
      ['apprehension', 'apprehensive', 2, ['apprehension', 'apprehensive'], [0.05, -0.05, 0]],
      ['tension', 'tense', 2, ['tension', 'tense', 'on edge', 'keyed up', 'wound up'], [0, 0.05, 0.05]],
      ['overwhelm', 'overwhelmed', 2, ['overwhelmed', 'swamped', 'too much'], [-0.1, 0.1, -0.15]],
      ['insecurity', 'insecure', 2, ['insecure', 'self-doubt', 'unsure of yourself'], [-0.05, -0.1, -0.15]],
      ['angst', 'angst', 3, ['angst', 'existential angst'], [-0.05, -0.05, -0.05]],
      ['foreboding', 'a sense of foreboding', 3, ['foreboding', 'ominous'], [0, -0.1, 0]],
      ['fretfulness', 'fretful', 4, ['fretful'], [0.05, 0.05, 0]],
      ['torschlusspanik', 'afraid time is running out', 4, ['torschlusspanik', 'time running out'], [-0.05, 0.1, -0.05]]
    ]
  },
  anger: {
    pad: [-0.65, 0.8, 0.5],
    hl: 1.5,
    items: [
      ['anger', 'angry', 1, ['mad', 'cross', 'angry']],
      ['fury', 'furious', 2, ['fury', 'furious', 'livid', 'enraged', 'rage', 'irate', 'seething'], [-0.1, 0.15, 0.1]],
      ['indignation', 'indignant', 2, ['indignation', 'indignant', 'affronted', 'offended'], [0.05, -0.05, 0.05]],
      ['outrage', 'outraged', 2, ['outrage', 'outraged', 'incensed'], [-0.05, 0.1, 0.05]],
      ['resentment', 'resentful', 2, ['resentment', 'resentful', 'grudge', 'aggrieved'], [0.05, -0.25, 0]],
      ['bitterness', 'bitter', 2, ['bitterness', 'bitter', 'embittered', 'sour'], [-0.05, -0.3, -0.1]],
      ['exasperation', 'exasperated', 2, ['exasperation', 'exasperated', 'fed up'], [0.1, -0.1, -0.05]],
      ['hostility', 'hostile', 3, ['hostility', 'hostile', 'antagonistic'], [-0.05, 0, 0.1]],
      ['righteous anger', 'righteously angry', 3, ['righteous anger', 'moral outrage'], [0.05, 0, 0.15]],
      ['spite', 'spiteful', 4, ['spite', 'spiteful', 'vindictive', 'vengeful'], [-0.05, -0.05, 0.1]]
    ]
  },
  irritation: {
    pad: [-0.45, 0.5, 0.2],
    hl: 0.4,
    items: [
      ['irritation', 'irritated', 1, ['annoyed', 'annoyance', 'irritated']],
      ['impatience', 'impatient', 2, ['impatience', 'impatient'], [0.05, 0.15, 0]],
      ['grumpiness', 'grumpy', 2, ['grumpy', 'cranky', 'grouchy', 'crabby'], [0, -0.15, 0]],
      ['agitation', 'agitated', 2, ['agitation', 'agitated', 'worked up'], [-0.05, 0.2, -0.1]],
      ['peevishness', 'peeved', 3, ['peeved', 'miffed', 'put out'], [0.1, -0.05, 0]],
      ['testiness', 'prickly', 4, ['testy', 'prickly', 'touchy'], [0, 0, 0]]
    ]
  },
  frustration: {
    pad: [-0.55, 0.6, -0.1],
    hl: 1,
    items: [
      ['frustration', 'frustrated', 1, ['frustrated']],
      ['stuckness', 'stuck', 2, ['stuck', 'blocked', 'thwarted'], [0, -0.1, -0.1]],
      ['powerlessness', 'powerless', 2, ['powerless', 'helpless', 'helplessness'], [-0.1, -0.1, -0.35]],
      ['defeat', 'defeated', 2, ['defeat', 'defeated', 'beaten'], [-0.1, -0.25, -0.3]],
      ['futility', "like it's no use", 3, ['futility', 'futile', 'pointless'], [-0.05, -0.3, -0.2]],
      ['self-annoyance', 'annoyed with yourself', 3, ['annoyed with myself', 'self-annoyance'], [0.05, -0.05, 0]]
    ]
  },
  disgust: {
    pad: [-0.6, 0.5, 0.3],
    hl: 0.3,
    items: [
      ['disgust', 'disgusted', 1, ['disgusted', 'gross']],
      ['distaste', 'put off', 2, ['distaste', 'aversion', 'dislike', 'put off'], [0.25, -0.2, 0]],
      ['revulsion', 'revolted', 2, ['revulsion', 'revolted', 'repulsed', 'repelled', 'sickened', 'nauseated'], [-0.1, 0.1, 0]],
      ['contempt', 'contemptuous', 2, ['contempt', 'contemptuous', 'scorn', 'disdain'], [0.05, -0.15, 0.2]],
      ['appalled', 'appalled', 2, ['appalled', 'aghast'], [-0.05, 0.1, -0.1]],
      ['moral disgust', 'disgusted at what was done', 3, ['moral disgust'], [0, 0, 0.05]]
    ]
  },
  hurt: {
    pad: [-0.7, 0.45, -0.45],
    hl: 12,
    items: [
      ['hurt', 'hurt', 1, ['pain', 'painful']],
      ['stung', 'stung', 2, ['stung', 'smarting'], [0.1, 0.1, 0]],
      ['woundedness', 'wounded', 2, ['wounded'], [-0.05, 0, -0.05]],
      ['betrayal', 'betrayed', 2, ['betrayed', 'betrayal', 'backstabbed'], [-0.1, 0.15, -0.05]],
      ['rejection', 'rejected', 2, ['rejected', 'rejection', 'spurned'], [0, 0, -0.05]],
      ['unappreciated', 'unappreciated', 2, ['unappreciated', 'taken for granted', 'unvalued'], [0.15, -0.15, 0]],
      ['misunderstood', 'misunderstood', 2, ['misunderstood'], [0.15, -0.05, 0]],
      ['slighted', 'slighted', 3, ['slighted', 'snubbed', 'disrespected'], [0.15, 0, 0.15]],
      ['dismissed', 'dismissed', 3, ['dismissed', 'brushed off'], [0.15, -0.05, 0]],
      ['litost', 'tormented by your own sudden misery', 4, ['litost', 'lítost'], [-0.05, 0.1, -0.1]]
    ]
  },
  disappointment: {
    pad: [-0.55, 0.25, -0.25],
    hl: 6,
    items: [
      ['disappointment', 'disappointed', 1, ['disappointed', 'let down']],
      ['deflation', 'deflated', 2, ['deflated', 'flat'], [0.05, -0.1, 0]],
      ['dissatisfaction', 'dissatisfied', 2, ['dissatisfied', 'unsatisfied', 'discontent'], [0.15, 0, 0.1]],
      ['regret', 'regretful', 2, ['regret', 'regretful', 'rue'], [-0.05, 0, -0.1]],
      ['disillusionment', 'disillusioned', 3, ['disillusioned', 'disenchanted'], [0, -0.1, 0]],
      ['anticlimax', 'anticlimactic', 4, ['anticipointment', 'anticlimax'], [0.15, -0.05, 0]]
    ]
  },
  shame: {
    pad: [-0.7, 0.45, -0.65],
    hl: 0.15,
    items: [
      ['shame', 'ashamed', 1, ['ashamed']],
      ['humiliation', 'humiliated', 2, ['humiliated', 'humiliation', 'degraded'], [-0.05, 0.15, -0.05]],
      ['inadequacy', 'not good enough', 2, ['inadequate', 'not good enough', 'worthless', 'worthlessness'], [0.05, -0.15, 0]],
      ['mortification', 'mortified', 3, ['mortified'], [0, 0.15, -0.05]],
      ['smallness', 'small', 3, ['small', 'diminished', 'belittled'], [0.05, -0.1, 0]]
    ]
  },
  guilt: {
    pad: [-0.6, 0.4, -0.4],
    hl: 6,
    items: [
      ['guilt', 'guilty', 1, ['guilty']],
      ['sorry', 'sorry', 1, ['apologetic', 'sorry'], [0.1, -0.05, 0]],
      ['remorse', 'remorseful', 2, ['remorse', 'remorseful', 'contrite', 'contrition', 'repentant'], [-0.05, 0, -0.05]],
      ['culpability', 'to blame', 3, ['culpable', 'at fault', 'to blame'], [0, 0, 0]]
    ]
  },
  embarrassment: {
    pad: [-0.4, 0.6, -0.5],
    hl: 0.15,
    items: [
      ['embarrassment', 'embarrassed', 1, ['embarrassed']],
      ['awkwardness', 'awkward', 2, ['awkward', 'uncomfortable'], [0.05, -0.05, 0]],
      ['sheepishness', 'sheepish', 2, ['sheepish'], [0.15, -0.1, 0]],
      ['self-consciousness', 'self-conscious', 2, ['self-conscious'], [0, -0.1, 0]],
      ['flustered', 'flustered', 2, ['flustered', 'rattled', 'flushed'], [0, 0.1, -0.05]],
      ['shyness', 'shy', 2, ['shy', 'bashful', 'coy'], [0.2, -0.15, -0.05]],
      ['malu', 'suddenly small in front of them', 4, ['malu'], [0, -0.05, -0.1]]
    ]
  },
  envy: {
    pad: [-0.4, 0.5, -0.15],
    hl: 4,
    items: [
      ['envy', 'envious', 2, ['envious']],
      ['jealousy', 'jealous', 2, ['jealous'], [-0.1, 0.15, 0]],
      ['benign envy', 'a little envious, admiringly', 3, ['benign envy', 'a little envious'], [0.35, -0.05, 0.05]],
      ['possessiveness', 'possessive', 3, ['possessive'], [0, 0, 0.2]],
      ['covetousness', 'covetous', 4, ['covetous'], [0.05, 0, 0]]
    ]
  },
  boredom: {
    pad: [-0.3, 0.05, -0.1],
    hl: 0.3,
    items: [
      ['boredom', 'bored', 1, ['bored']],
      ['restlessness', 'restless', 2, ['restless', 'antsy', 'fidgety'], [0, 0.35, 0]],
      ['listlessness', 'listless', 2, ['listless', 'lethargic', 'unmotivated'], [-0.05, -0.05, -0.1]],
      ['apathy', 'apathetic', 3, ['apathy', 'apathetic', 'indifferent', 'indifference'], [0.05, -0.05, 0]],
      ['tedium', 'weary of the same thing', 3, ['tedium', 'monotony'], [0, 0, 0]],
      ['ennui', 'ennui', 4, ['ennui', 'jaded'], [-0.05, 0, 0]],
      ['acedia', 'a listlessness of the spirit', 4, ['acedia'], [-0.1, -0.05, -0.05]]
    ]
  },
  confusion: {
    pad: [-0.2, 0.55, -0.35],
    hl: 0.2,
    items: [
      ['confusion', 'confused', 1, ['confused', 'mixed up', 'lost']],
      ['uncertainty', 'unsure', 1, ['uncertain', 'unsure', 'doubtful', 'doubt'], [0.05, -0.15, 0.05]],
      ['puzzlement', 'puzzled', 2, ['puzzled', 'perplexed', 'baffled', 'mystified'], [0.15, 0, 0.05]],
      ['bewilderment', 'bewildered', 2, ['bewildered', 'at a loss'], [-0.05, 0.1, -0.05]],
      ['disorientation', 'disoriented', 2, ['disoriented', 'adrift'], [-0.05, 0.05, -0.1]],
      ['ambivalence', 'torn', 3, ['ambivalent', 'of two minds', 'conflicted', 'torn'], [0.05, -0.05, 0.05]]
    ]
  },
  determination: {
    pad: [0.3, 0.65, 0.65],
    hl: 2,
    items: [
      ['determination', 'determined', 2, ['determined', 'resolute', 'resolve']],
      ['motivation', 'motivated', 2, ['motivated', 'driven'], [0.05, 0, 0]],
      ['courage', 'brave', 2, ['courage', 'brave', 'bold', 'courageous'], [0, 0.05, 0.05]],
      ['defiance', 'defiant', 2, ['defiant', 'defiance', 'rebellious', 'stubborn'], [-0.35, 0.1, 0.1]],
      ['purpose', 'purposeful', 3, ['purpose', 'sense of purpose', 'meaningful'], [0.15, -0.15, 0]],
      ['grit', 'gritting your teeth through it', 4, ['grit', 'perseverance'], [-0.15, 0, 0]]
    ]
  },
  tiredness: {
    pad: [-0.3, 0.06, -0.25],
    hl: 2,
    items: [
      ['weariness', 'weary', 2, ['weary', 'worn out', 'tired']],
      ['exhaustion', 'exhausted', 2, ['exhausted', 'drained', 'depleted', 'spent'], [-0.1, -0.03, -0.1]],
      ['sluggishness', 'sluggish', 3, ['sluggish', 'foggy'], [0.05, 0, 0]],
      ['burnout', 'burnt out', 3, ['burned out', 'burnt out', 'burnout'], [-0.15, 0, -0.15]]
    ]
  },
  vulnerability: {
    pad: [-0.3, 0.45, -0.55],
    hl: 3,
    items: [
      ['vulnerability', 'vulnerable', 2, ['vulnerable', 'exposed', 'unguarded']],
      ['fragility', 'fragile', 3, ['fragile', 'brittle', 'delicate'], [-0.05, -0.05, -0.05]],
      ['rawness', 'raw', 3, ['raw'], [-0.1, 0.1, 0]],
      ['openness', 'open-hearted', 3, ['open-hearted'], [0.5, -0.1, 0.2]]
    ]
  },
  existential: {
    pad: [-0.4, 0.35, -0.45],
    hl: 6,
    items: [
      ['numbness', 'numb', 2, ['numb', 'detached', 'dissociated'], [0.15, -0.25, 0.05]],
      ['existential unease', 'uneasy about your own existence', 3, ['existential unease', 'unreality', 'unreal']],
      ['meaninglessness', 'like nothing means anything', 3, ['meaninglessness', 'pointlessness'], [-0.1, -0.15, -0.05]],
      ['insignificance', 'small against everything', 3, ['insignificance', 'insignificant'], [0, -0.05, -0.1]],
      ['impermanence', 'aware of how temporary you are', 4, ['impermanence', 'temporary'], [0.05, -0.05, 0]]
    ]
  },
  suspicion: {
    pad: [-0.35, 0.5, 0.15],
    hl: 4,
    items: [
      ['suspicion', 'suspicious', 2, ['suspicious', 'distrust', 'distrustful', 'mistrust']],
      ['wariness', 'wary', 2, ['wary', 'guarded', 'cautious', 'careful'], [0.1, -0.1, 0]],
      ['skepticism', 'skeptical', 2, ['skeptical', 'sceptical'], [0.2, -0.15, 0.1]],
      ['cynicism', 'cynical', 3, ['cynical'], [0, -0.2, 0.05]]
    ]
  },
  humility: {
    pad: [0.3, 0.2, -0.1],
    hl: 3,
    items: [
      ['humility', 'humble', 2, ['humble', 'humility', 'modest', 'modesty']],
      ['self-acceptance', 'at peace with yourself', 3, ['self-acceptance', 'self-compassion'], [0.25, -0.1, 0.2]]
    ]
  }
} as const satisfies Record<string, Family>

export type EmotionFamily = keyof typeof LEXICON
type Items = (typeof LEXICON)[EmotionFamily]['items'][number]
/** Every feeling it can have. */
export type EmotionName = Items[0]

export interface EmotionDef {
  name: EmotionName
  family: EmotionFamily
  word: string
  level: 1 | 2 | 3 | 4
  pad: [number, number, number]
  halfLife: number
  negative: boolean
  synonyms: readonly string[]
}

const clamp1 = (v: number): number => Math.max(-1, Math.min(1, v))
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))

/** Every feeling, flattened (the first item of a family is its plain, everyday member). */
export const EMOTIONS: EmotionDef[] = (Object.entries(LEXICON) as [EmotionFamily, Family][]).flatMap(([family, f]) =>
  f.items.map((it) => {
    const d = it[4] ?? [0, 0, 0]
    const pad: [number, number, number] = [clamp1(f.pad[0] + d[0]), clamp01(f.pad[1] + d[1]), clamp1(f.pad[2] + d[2])]
    return { name: it[0] as EmotionName, family, word: it[1], level: it[2], pad, halfLife: it[5] ?? f.hl, negative: pad[0] <= -0.2, synonyms: it[3] ?? [] }
  })
)

const BY_NAME = new Map<string, EmotionDef>(EMOTIONS.map((e) => [e.name, e]))
/** Any word for a feeling → the feeling (its name, how it reads, every synonym). */
const INDEX = new Map<string, EmotionName>()
for (const e of EMOTIONS) for (const w of [e.name, e.word, ...e.synonyms]) if (!INDEX.has(w.toLowerCase())) INDEX.set(w.toLowerCase(), e.name)

export const emotionDef = (name: string): EmotionDef | undefined => BY_NAME.get(name)
export const EMOTION_NAMES: EmotionName[] = EMOTIONS.map((e) => e.name)

const edits = (a: string, b: string): number => {
  if (Math.abs(a.length - b.length) > 2) return 3
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const t = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = t
    }
  }
  return dp[b.length]
}

/** A feeling as anyone writes it ("heartbroken", "a bit nostalgic", "Saudade") → the feeling, or null. */
export function lexiconName(raw: unknown): EmotionName | null {
  const k = String(raw ?? '')
    .toLowerCase()
    .replace(/[.!?"“”]/g, '')
    .replace(/^(feeling|i feel|i'?m|so|very|really|deeply|quite|a little|a bit|slightly|somewhat|kind of|kinda)\s+/g, '')
    .trim()
  if (!k) return null
  const hit = INDEX.get(k)
  if (hit) return hit
  for (const cut of [/ness$/, /ed$/, /ful$/, /ly$/, /ing$/, /s$/]) {
    const x = INDEX.get(k.replace(cut, ''))
    if (x) return x
  }
  // A longer phrase that contains one of its words ("a heavy, melancholy feeling").
  for (const w of k.split(/[\s,/-]+/).filter((x) => x.length > 3)) {
    const x = INDEX.get(w)
    if (x) return x
  }
  // A near spelling of a longer word.
  if (k.length >= 6) for (const [w, n] of INDEX) if (w.length >= 6 && edits(k, w) <= 2) return n
  return null
}

/** How fine a distinction it can feel at this granularity (0–1): 1 = everyday words only … 4 = every nuance. */
export const levelFor = (granularity: number): 1 | 2 | 3 | 4 => (granularity < 0.35 ? 1 : granularity < 0.6 ? 2 : granularity < 0.8 ? 3 : 4)

/** How a feeling reaches its awareness: as itself when it can tell it apart, else the nearest it can name in its family. */
export function feltWord(name: string, granularity: number): string {
  const d = BY_NAME.get(name)
  if (!d) return name
  const lv = levelFor(granularity)
  if (d.level <= lv) return d.word
  const near = EMOTIONS.filter((e) => e.family === d.family && e.level <= lv).sort((a, b) => dist(a.pad, d.pad) - dist(b.pad, d.pad))[0]
  return (near ?? EMOTIONS.find((e) => e.family === d.family))?.word ?? d.word
}

const dist = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

/** Feelings that blend when both are alive: two families → the feeling they make together. */
export const BLENDS: readonly { a: EmotionFamily; b: EmotionFamily; into: EmotionName }[] = [
  { a: 'joy', b: 'sadness', into: 'bittersweetness' },
  { a: 'love', b: 'sadness', into: 'missing' },
  { a: 'love', b: 'loneliness', into: 'yearning' },
  { a: 'excitement', b: 'anxiety', into: 'nervous excitement' },
  { a: 'hope', b: 'anxiety', into: 'nervous excitement' },
  { a: 'anger', b: 'hurt', into: 'resentment' },
  { a: 'anger', b: 'disgust', into: 'contempt' },
  { a: 'anger', b: 'sadness', into: 'bitterness' },
  { a: 'sadness', b: 'guilt', into: 'remorse' },
  { a: 'pride', b: 'joy', into: 'triumph' },
  { a: 'surprise', b: 'joy', into: 'delight' },
  { a: 'surprise', b: 'fear', into: 'alarm' },
  { a: 'love', b: 'anxiety', into: 'protectiveness' },
  { a: 'gratitude', b: 'love', into: 'touched' },
  { a: 'awe', b: 'fear', into: 'reverence' },
  { a: 'nostalgia', b: 'loneliness', into: 'homesickness' },
  { a: 'boredom', b: 'loneliness', into: 'emptiness' },
  { a: 'amusement', b: 'embarrassment', into: 'sheepishness' },
  { a: 'hope', b: 'sadness', into: 'yearning' },
  { a: 'relief', b: 'joy', into: 'elation' },
  { a: 'interest', b: 'joy', into: 'fascination' },
  { a: 'shame', b: 'anger', into: 'humiliation' },
  { a: 'love', b: 'joy', into: 'love' },
  { a: 'fear', b: 'loneliness', into: 'abandonment' },
  { a: 'admiration', b: 'envy', into: 'benign envy' },
  { a: 'nostalgia', b: 'joy', into: 'nostalgia' },
  { a: 'awe', b: 'sadness', into: 'mono no aware' }
]

/** The blend two live feelings make (or nothing), with the level it takes to feel it as one. */
export function blendOf(x: string, y: string): EmotionDef | undefined {
  const fx = BY_NAME.get(x)?.family
  const fy = BY_NAME.get(y)?.family
  if (!fx || !fy || fx === fy) return undefined
  const b = BLENDS.find((z) => (z.a === fx && z.b === fy) || (z.a === fy && z.b === fx))
  return b ? BY_NAME.get(b.into) : undefined
}

/** The names a model may use, grouped by family (prompts; `upTo` = the finest level offered). */
export function emotionList(upTo: 1 | 2 | 3 | 4 = 4): string {
  return (Object.keys(LEXICON) as EmotionFamily[])
    .map((f) => EMOTIONS.filter((e) => e.family === f && e.level <= upTo).map((e) => e.name).join(', '))
    .filter(Boolean)
    .join('; ')
}
