// Generates fixtures/sample.epub — an original, valid EPUB 3 book about
// reading and AI co-reading. Run from the project root:
//   node scripts/make-fixtures.mjs
//
// The generated archive is deterministic (fixed timestamps). `mimetype` is the
// first ZIP entry and is stored uncompressed, as the EPUB specification requires.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import JSZip from 'jszip'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const fixturesDir = path.join(root, 'fixtures')
const outFile = path.join(fixturesDir, 'sample.epub')

const TITLE = '共读的边界'
const AUTHOR = '沈知微'
const LANGUAGE = 'zh-CN'
const FIXED_DATE = new Date('2026-01-01T00:00:00Z')
const MODIFIED = '2026-01-01T00:00:00Z'

const CSS = `:root { color-scheme: light; }
body { font-family: "Noto Serif SC", "Songti SC", serif; line-height: 1.85; margin: 0 auto; max-width: 36em; padding: 1.5em; }
h1 { font-size: 1.6em; line-height: 1.35; border-bottom: 1px solid #d8d2c4; padding-bottom: 0.5em; }
h2 { font-size: 1.25em; margin-top: 1.8em; }
h3 { font-size: 1.08em; margin-top: 1.4em; }
blockquote { margin: 1.2em 0; padding: 0.2em 1em; border-left: 3px solid #b9a77c; color: #4c463a; background: #faf7ef; }
pre { background: #f4f1e8; padding: 1em; overflow-x: auto; border-radius: 4px; }
code { font-family: "JetBrains Mono", Consolas, monospace; }
`

const STYLE_LINK = '<link rel="stylesheet" type="text/css" href="../styles/book.css"/>'

function xhtml(title, body) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${LANGUAGE}" lang="${LANGUAGE}">
<head>
  <meta charset="utf-8"/>
  <title>${title}</title>
  ${STYLE_LINK}
</head>
<body>
${body}
</body>
</html>
`
}

const preface = xhtml(
  '前言 · 为什么还要一起读',
  `  <section epub:type="preface" id="preface">
    <h1 id="preface-title">前言 · 为什么还要一起读</h1>
    <p>小时候读书，是一件很安静的事。一盏台灯，一把椅子，一本翻得起了毛边的旧书，世界就被关在了门外。那时的我以为，阅读天然是孤独的：一个人走进文字，一个人在心里发问，再一个人合上书，把没有说完的话留在页边。后来我才慢慢明白，孤独并不等于独自一人。每一个认真的读者，其实都在和作者争辩，和从未谋面的其他读者交换眼神，也和在多年以后重新翻开同一页的自己交谈。</p>
    <p>如今，书桌旁多了一位新的伙伴。它读得比我们快得多，记得比我们牢得多，可以在几秒钟里把一本几十万字的著作压缩成几条要点。面对这样的伙伴，人们很自然地分成两派：一派相信机器终将替我们读完所有的书，另一派则担心阅读会在这样的代劳中失去灵魂。这本书不想加入任何一派的阵营，它只想提出一个更朴素的问题：当机器已经能够替我们总结时，一个读者为什么还要亲自读？</p>
    <p>我们的回答是：因为阅读的价值从来不只在结论里。真正改变一个人的，是他在某个句子前停下来的那一刻，是他发现自己既不能完全同意、也无法轻易反驳时的迟疑，是他合上书之后仍愿意带着问题生活的那几天。这些东西无法被摘要，也无法被外包。它们需要一个读者亲自在场，需要时间，也需要一位懂得在恰当的时候保持沉默的同伴。</p>
    <p>所以，这本书谈论的是<strong>共读的边界</strong>。这个词有两层意思。第一层是人与机器之间的边界：哪些事情可以交给 AI，哪些事情必须由自己完成；第二层是阅读本身的边界：一本书在哪里结束，而读者的生活又从哪里开始。好的共读者既不会让机器越界替自己思考，也不会把书封成一座拒绝一切外来声音的孤岛。</p>
    <p>在动笔之前，我曾犹豫要不要把 AI 称作“伙伴”。这个词听起来过于亲密，仿佛一台机器真的会坐在你对面，为你倒上一杯茶。但转念一想，我们其实早就习惯把纸页称作“无声的朋友”，把陪伴我们多年的旧书称作“老相识”。称呼并不改变事物的本质，它只是表明我们准备以怎样的姿态与之相处。把 AI 当作伙伴，并不意味着把它拟人化，而是提醒自己：与它互动的方式，可以是商量而不是命令，是追问而不是索取。</p>
    <p>这本小书里的例子，大多来自我自己的阅读笔记，也有一些是为了说明问题而虚构的场景。它们并不构成某种必须遵循的规范，只是一些走过弯路之后的小小总结。如果你在阅读的过程中屡屡摇头，甚至想提笔反驳，那也很好——毕竟，在页边思考，本来就包括对这本书本身的思考。</p>
    <p>接下来的几章，我们会谈到页边批注的写法，谈到慢下来的姿势，谈到怎样让机器学会等待，也谈到页边的声音如何反过来塑造我们。愿你在读完这本小书之后，愿意重新拿起一本搁置已久的书，在旁边写下一个属于自己的问题。</p>
  </section>`,
)

const chapter1 = xhtml(
  '第一章 · 书页之间的第三条路',
  `  <section epub:type="chapter" id="chapter-1">
    <h1 id="ch1-title">第一章 · 书页之间的第三条路</h1>
    <p>关于阅读，我们习惯了两条路。第一条路通往作者：我们努力弄清他究竟想说什么，把他的论证一层层剥开，直到触到那个最核心的主张。第二条路通往自己：我们关心这本书对我有什么用，它能解决我的什么困惑，它能给我带来怎样的改变。这两条路都无可厚非，但如果只有它们，阅读往往会变成一场要么仰视、要么索取的旅程。</p>
    <p>还存在第三条路：把阅读看作一次<em>共同在场</em>。作者写下了他的话，读者带着自己的经验来到文本面前，二者之间留出了一片空隙。意义就在这片空隙里生长，它既不完全属于作者，也不完全属于读者。页边，正是这片空隙最具体的形状。</p>
    <h2 id="margin">一、把问题留在页边</h2>
    <p>许多人把页边看成书的附属品，仿佛只有正文才值得认真对待。可如果你翻开一本被反复读过的旧书，最先吸引你的往往不是正文，而是那些密密麻麻的铅笔字。它们是另一个读者留下的路标：有人在这里写“存疑”，有人在这里画了一个大大的问号，有人只写了一句“想起外婆的院子”。这些字迹未必高明，却真实地记录了一次阅读的发生。</p>
    <p>页边最可贵的地方，在于它允许不完整。正文要求作者把话说圆，页边却允许读者只说半句话。你可以只写一个词，可以在句子下面画一条颤抖的线，可以把书页折起一个角。重要的是，你在那个瞬间没有让自己滑过去，而是稍稍停留，把念头固定了下来。念头一旦被写下，就从一个转瞬即逝的心理事件，变成了一件可以在日后重新检视的东西。</p>
    <p>进入数字阅读时代之后，页边换了一副模样。它可能是一条被高亮的句子，一段附在旁边的批注，或者一个与全书位置绑定的摘录。形式变了，本质却没有变：我们仍然需要一个地方，安放那些在阅读途中冒出来的、尚未成形的想法。屏幕上的页边甚至比纸页更加宽敞——它可以容纳你一生中对同一段话写下的所有回应，并且从不嫌拥挤。</p>
    <blockquote><p>页边不是正文的注脚，而是读者自己的第一稿。它不必正确，但必须诚实；不必完整，但要留下追问的痕迹。</p></blockquote>
    <p>当然，把问题留在页边，并不意味着对每个句子都吹毛求疵。真正值得写下的，是那些让你稍感意外、稍感不安、或者忽然与自己的生活接通了的地方。你的笔迹会自动替你筛出这些时刻。久而久之，页边就成了一幅只属于你的地图，标记着你在书中真正停留过的位置。</p>
    <h2 id="slow">二、慢下来的一方</h2>
    <p>在共读的关系里，机器几乎总是快的那一方。它可以在你读完一段的时间里读完一章，在你读完一章的时间里读完一本书。快有快的好处：它能替你记住庞杂的人物关系，能在你迷惑时迅速找出一段被遗忘的伏笔，也能把作者绕来绕去的论证摆成一张清楚的表格。但快也带来一种诱惑，让人误以为知道得越多、越快，就读得越好。</p>
    <p>慢下来的一方需要承担另一种责任。慢不是反应迟钝，而是愿意让一个句子在心里多待一会儿，愿意在得出结论之前先忍受一段时间的模糊。许多重要的理解，恰恰发生在“我还没有完全弄懂”的那段时间里。如果你因为机器已经给出了答案，就跳过这段模糊，你得到的只是一份正确的结论，而不是一次真正的理解。</p>
    <p>因此，我们不妨在共读开始之前，先和机器约法三章。这些约定并不是限制它，而是提醒我们自己：</p>
    <ul>
      <li><strong>先读原文，再看解读。</strong>没有经过自己阅读的总结，只是别人的记忆。</li>
      <li><strong>先说出自己的理解，再请对方补充。</strong>你的初稿哪怕粗糙，也是思考真正的起点。</li>
      <li><strong>允许沉默。</strong>不是每个问题都需要立刻得到回答，有些问题值得带回生活里慢慢发酵。</li>
    </ul>
    <p>这些约定看起来简单，真正做起来却需要一点定力。当你读到一个似懂非懂的段落，而机器已经在一旁准备好了清晰流畅的解释时，要忍住不去看，并不容易。但如果你每次都忍不住，你就永远只能停留在“听懂了别人解释”的层面，而无法体会到“我自己终于想通了”的喜悦。后一种喜悦来得慢，却会留下来。</p>
    <p>做到这三点并不容易。我们习惯了一有疑问就立刻搜索，习惯了让答案先于困惑抵达。但共读的技艺，正是在这些微小的克制中慢慢养成的。当你愿意做慢下来的那一方，机器才会从一台答案机器，变成一位真正的同行者。</p>
    <p>慢，还意味着允许自己走神。阅读时偶尔飘远的思绪，未必都是敌人。它可能正在把你刚才读到的东西，与你记忆深处的某件事悄悄连接起来。许多读者都有过这样的体验：眼睛还停在页面上，心却已经飞到了十年前的一个下午；等回过神来，你忽然明白了作者那句话真正的分量。对这样的时刻，不妨宽容一些，把它们记在页边，再回到文字里来。</p>
  </section>`,
)

const chapter2 = xhtml(
  '第二章 · 让机器学会等待',
  `  <section epub:type="chapter" id="chapter-2">
    <h1 id="ch2-title">第二章 · 让机器学会等待</h1>
    <p>一位好的共读者，最重要的品质是什么？不是博学，不是雄辩，而是知道什么时候该开口，什么时候该把话咽回去。这个道理对人成立，对机器同样成立。一个总是在你刚读完第一句就急着给出全文总结的伙伴，无论多么聪明，都很难陪你读得深入。</p>
    <p>让机器学会等待，听起来有些矛盾。机器的天性就是立刻给出回应，而我们能做的，是在提问的方式上为它留出停顿的空间。比如，不要求它一次给出全部看法，而是请它先复述你的问题；不要求它替你下判断，而是请它把几种可能的解释并排放在一起，由你自己掂量。</p>
    <h2 id="pause">一、停顿的价值</h2>
    <p>停顿在阅读中扮演的角色，常常被低估。当我们被一段文字突然卡住，第一反应往往是焦躁：是不是我理解力不够？是不是我漏掉了什么背景？于是我们急忙翻到下一段，或者干脆跳过。可恰恰是这个卡住的地方，最可能隐藏着作者最用力的思考，也最可能触动我们原有的观念。</p>
    <p>停顿给了我们一个机会，去分辨自己究竟卡在哪里。是有一个词不认识？是前提没有被交代清楚？还是文章的结论与我多年的信念相冲突？这几种“卡住”的治疗方法完全不同：第一种需要查词，第二种需要回到前文，第三种则需要一场诚实的自我对话。如果不停下来，我们永远不会知道自己属于哪一种。</p>
    <p>与机器共读时，停顿还需要一点刻意的安排。你不必把整章内容一次性地交给它，也不必在提问时把自己的困惑全盘托出。可以先只给它一个段落，告诉它你此刻最想弄清的一件事，看看它会如何回应。限制信息并不意味着不信任，而是为了让对话有一个可以停靠的焦点。焦点越清楚，它给出的回应就越可能真正帮助到你，而不是变成一篇面面俱到的泛泛之谈。</p>
    <p>有时，我们也可以主动请机器一起停顿。当你发现某个地方让你不舒服，不必急着问它“这是不是对的”，可以先把你此刻的感受描述给它：“我读到这里有些抵抗，但说不清为什么。”请它只做一件事：帮你看清这份抵抗里包含了几种不同的声音。你会发现，仅仅是把它说出来，模糊的情绪就开始有了轮廓。</p>
    <blockquote><p>等待不是无所事事，而是给理解留出生长的余地。一颗种子不会因为被反复刨开查看而长得更快。</p></blockquote>
    <p>当然，停顿不是目的。我们不是为了卡住而卡住，也不是要在每一个段落前冥想到天明。停顿的意义在于，它让接下来的前进有了方向。就像河流在转弯处会慢下来，那是因为它正在积蓄力量，准备流向更远的地方。</p>
    <h2 id="layers">二、追问的层次</h2>
    <p>提问是一门分层的手艺。最初级的问题关心事实：这句话是谁说的？这个词在这里是什么意思？接下来一层的问题关心解释：作者为什么这样说？这段论证想说服的是谁？再往上，问题开始触及判断：我接受这个说法吗？它在什么情况下会失效？它与我自己的生活有什么关系？</p>
    <p>与机器共读时，一个常见的误区是把所有问题都压平成第一层。我们问它“这段话讲了什么”，它给出清晰的概括；我们问它“这个人是谁”，它列出准确的生平。这些回答当然有用，但如果对话永远停在这一层，机器就只是一本更快的词典。真正有意思的共读，需要我们愿意往更高的层次走。</p>
    <h3 id="layers-detail">事实、解释与判断</h3>
    <p>让我们用一个小例子来说明这三层的区别。假设你在读一篇讨论“专注力”的文章，作者写道：“每一次分心，都是练习回到当下的机会。”一个事实层面的问题是：作者所说的“分心”具体指什么？一个解释层面的问题是：作者为什么要把令人沮丧的分心重新描述成一种机会？而一个判断层面的问题则是：我愿意接受这种说法吗？它在什么时候会变成对自己的一种苛求？</p>
    <p>这三个层次并没有绝对的先后顺序，但它们像三级台阶，引导我们一步步从文本的表面走向深处。在与 AI 共读时，你可以明确地告诉它你此刻想站在哪一层，也可以请它指出你的问题停在了哪一层。下面这份约定，是我们在一段时间的实践中慢慢整理出来的：</p>
    <pre><code>共读约定
一、先写下自己的理解，再请对方发言。
二、引用原文时，标明章节与位置。
三、区分事实、解释与判断，不把它们混在一起。
四、允许说“我不知道”，也允许改变主意。</code></pre>
    <p>你也许会觉得这样的约定过于郑重。但郑重并不是坏事。它提醒我们，共读不是闲聊，也不是考试，而是一件需要双方都认真对待的事情。当机器按照这样的约定回应你时，它就不再是高高在上的解答者，而是一位训练有素的同伴。</p>
    <p>值得一提的是，“允许说我不知道”这一条，对人和机器同样重要。许多人在课堂上不敢提问，是怕暴露自己的无知；许多人在使用 AI 时不停追问，则是希望尽快消除那种悬而未决的不适感。但真正的理解从来不是在一瞬间完成的，它需要一段允许自己暂时无知的宽限期。愿意在这段时间里停留的人，往往才能走得最远。</p>
    <p>需要强调的是，分清层次并不是为了把阅读变成一套冰冷的流程。恰恰相反，当我们知道一个问题属于哪一层，才更容易看见它真正的分量。事实的问题可以查证，解释的问题需要比较，判断的问题则必须由你自己承担。没有人能替你承担最后那一层，机器也不能。</p>
  </section>`,
)

const chapter3 = xhtml(
  '第三章 · 页边的回声',
  `  <section epub:type="chapter" id="chapter-3">
    <h1 id="ch3-title">第三章 · 页边的回声</h1>
    <p>写下来的东西会回声。几个月前你在某一页旁边随手写下的疑问，可能在另一个失眠的夜晚突然回到你耳边，带着你当初没有预料到的答案。更有意思的是，当你把这句话读给另一个人——或者一台机器——听时，它又会激发出新的回声。阅读的乐趣，很大一部分就藏在这些层层叠叠的回声里。</p>
    <p>回声有一个特点：它总是带着出发地的痕迹，却又不是原声的简单重复。当 AI 伙伴把你的一段批注复述给你听时，你常常会惊讶地发现，自己原本模糊的感觉被整理成了几个清楚的要点，而其中某一个要点似乎并不是你真正想说的。这种轻微的错位非常宝贵，它给了你一个修正自己的机会：不，我想表达的不是这个，而是那个。就在这一次次的修正中，想法才慢慢变得准确。</p>
    <h2 id="echo">一、从摘录到对话</h2>
    <p>许多人做读书笔记的方式是抄写。抄下那些漂亮的句子，工工整整地排列在笔记本里，仿佛这样就把书里的智慧搬回了家。可如果摘录旁边什么都没有，那些句子往往只是被搬了家，并没有真正住进我们的心里。摘录是对话的开始，而不是结束。</p>
    <p>从摘录走向对话，只需要在原文旁边多写一行字。那一行字可以是一个理由，说明你为什么要抄下它；可以是一个反例，指出它在什么地方站不住脚；也可以是一个联想，讲述它让你想起了什么。这行字才是真正属于你的东西。原文是作者的声音，回应是你的声音，二者并置，对话才得以发生。</p>
    <ul>
      <li><strong>摘录</strong>：原样保存触动你的那一段，不改写，不省略。</li>
      <li><strong>定位</strong>：记下它在书中的位置，让它随时可以被重新找到。</li>
      <li><strong>回应</strong>：写下你的理由、反例或联想，哪怕只有一句话。</li>
    </ul>
    <p>有的人担心，把自己不成熟的批注讲给 AI 听，会被它的博学衬托得幼稚可笑。这种担心是多余的。共读不是为了展示自己懂得多少，而是为了让自己懂得更多。一位好的同伴不会嘲笑你蹩脚的表述，反而会从那些磕磕绊绊的话里，听出你真正关心的问题。退一步说，就算它的回应并不总是切中要害，你在努力把想法说清楚的过程中，也已经比沉默时走得更远了。</p>
    <p>当你把这样的摘录与回应拿给 AI 伙伴看时，它会立刻明白你想讨论的是哪一段，也能顺着你的思路继续追问。它也许会问：“你写的这个反例，是否同样适用于作者在上一章提出的观点？”这样的问题，会把你从零散的感想带回到更完整的思考之中。对话之所以有力量，正是因为它从不满足于第一个回答。</p>
    <h2 id="limits">二、不确定性的诚实</h2>
    <p>机器说话往往很确定。它用流畅的句式给出条理分明的回答，让人很容易忘记，那些回答不过是基于概率的推测。作为读者，我们需要对这份流畅保持一份清醒：一个听起来无懈可击的总结，可能恰好漏掉了原文中最微妙、最矛盾的部分；一段旁征博引的解释，可能把不同学者的观点混在了一起。</p>
    <p>因此，在与 AI 共读时，我们不仅要问“它说得对不对”，还要问“它有多确定”“它是从哪里知道的”“它可能漏掉了什么”。更重要的是，当它给出的回答与原文有出入时，我们要有回到原文去核对的习惯。原文永远是最可靠的依据，而机器只是帮我们更快地找到值得核对的地方。</p>
    <p>这种核对并不是不信任，而恰恰是认真对待。试想一位热心的朋友替你查资料，你当然感激他的帮忙，但在把关键结论写进文章之前，你仍然会自己翻一遍原始出处。对机器也应如此：把它的回答当作一张指路的地图，而不是脚下的土地。地图可能画错一条小路，但只要你愿意对照着走，它依然能帮你节省许多时间。</p>
    <blockquote><p>对机器的不确定性保持诚实，也是对自己的不确定性保持诚实：承认“我还没有想清楚”，往往比假装已经懂了更接近智慧。</p></blockquote>
    <p>同样，我们也该允许机器说“原文没有直接说明这一点”。一个敢于承认边界的同伴，比一个永远自信的解答者更值得信任。共读的默契，就是在这样的彼此诚实中一点点建立起来的。</p>
    <p>回声不会凭空产生。你先发出一个真实的声音，它才会带着新的内容返回。页边的字迹越是诚实，返回的回声就越是丰富。</p>
  </section>`,
)

const afterword = xhtml(
  '后记 · 慢下来的读者',
  `  <section epub:type="afterword" id="afterword">
    <h1 id="afterword-top">后记 · 慢下来的读者</h1>
    <p>写这本小书的过程，也是一次重新学习阅读的过程。为了把“共读”这件事说清楚，我不得不一次次回到自己的书桌前，回想那些真正让我停留的书页：它们大多不是最著名的著作，有些甚至已经被我忘掉了名字，但我仍然记得当时在页边写下的某句话，记得窗外的光线，记得那种“原来还可以这样想”的震动。</p>
    <p>技术的变化总是很快。今天让我们惊讶的模型，明天也许就会变得像纸笔一样平常。但无论工具怎样更替，阅读中最珍贵的那一部分似乎从未改变：它需要一个人愿意安静下来，需要一个人敢于承认自己不知道，需要一个人在别人的文字面前保持诚实，既不被轻易说服，也不为反对而反对。</p>
    <p>最后，我想把这本书献给我读过的那几本旧书，以及所有在页边留下过字迹的陌生读者。我们从未谋面，却在同一页纸上交换过疑问、惊叹与迟疑。如今，页边又多了一位新的伙伴，它读得更快，也记得更牢。愿我们都能在它的陪伴下，成为一个更耐心、更诚实、也更愿意追问的读者。</p>
    <h2 id="reread">重读是一种方法</h2>
    <p>如果你问我，在所有的阅读方法中最推荐哪一种，我会说是重读。一本值得重读的书，往往不是那些第一次读就觉得精彩绝伦的书，而是那些你读完之后还会不时想起、总觉得有些地方没有读透的书。这样的书值得你隔一段时间再打开一次，带着新的经历，坐到同一个句子面前。</p>
    <p>重读的时候，不妨先翻一翻自己从前留下的批注。你可能会为当初的天真感到好笑，也可能会惊讶于那时的自己竟然如此敏锐。无论哪一种反应，都是宝贵的：它让你看见自己的变化，也让你意识到，一本书的意义从来不是一次给定的，而是在反复的阅读中不断生成的。</p>
    <p>如今，我把 AI 当作这样一位重读的伙伴。它不会疲倦，不会因为我把同一个问题问了三遍而露出不耐烦的神色；它也常常能看到我忽略的细节，提醒我某个观点在另一章里还有不同的表述。但每当我准备接受它的结论时，我都会想起这本书里反复说过的那句话：<strong>让它的话成为路标，而不是终点。</strong></p>
    <p>如果你读到这里，愿意合上屏幕，去拿起一本真正的书，在旁边写下一个只属于你的问题，那么这本小书的任务就完成了大半。剩下的那一小半，要靠你在往后的每一个安静的时刻，慢慢完成。</p>
  </section>`,
)

// Auxiliary document: listed in the spine with linear="no" and absent from the TOC.
// A conforming reader skips it; the parser must not expose it as a readable chapter.
const colophon = xhtml(
  '版权页',
  `  <section epub:type="colophon" id="colophon">
    <h1>版权页</h1>
    <p>《共读的边界》· 沈知微 著 · 虚构示例文档，仅用于 DSH Reader 的功能演示与测试。</p>
  </section>`,
)

const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`

const navXhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${LANGUAGE}" lang="${LANGUAGE}">
<head>
  <meta charset="utf-8"/>
  <title>目录</title>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>目录</h1>
    <ol>
      <li><a href="text/preface.xhtml">前言 · 为什么还要一起读</a></li>
      <li><a href="text/chapter-1.xhtml">第一章 · 书页之间的第三条路</a>
        <ol>
          <li><a href="text/chapter-1.xhtml#margin">一、把问题留在页边</a></li>
          <li><a href="text/chapter-1.xhtml#slow">二、慢下来的一方</a></li>
        </ol>
      </li>
      <li><a href="text/chapter-2.xhtml">第二章 · 让机器学会等待</a>
        <ol>
          <li><a href="text/chapter-2.xhtml#pause">一、停顿的价值</a></li>
          <li><a href="text/chapter-2.xhtml#layers">二、追问的层次</a>
            <ol>
              <li><a href="text/chapter-2.xhtml#layers-detail">事实、解释与判断</a></li>
            </ol>
          </li>
        </ol>
      </li>
      <li><a href="text/chapter-3.xhtml">第三章 · 页边的回声</a>
        <ol>
          <li><a href="text/chapter-3.xhtml#echo">一、从摘录到对话</a></li>
          <li><a href="text/chapter-3.xhtml#limits">二、不确定性的诚实</a></li>
        </ol>
      </li>
      <li><a href="text/afterword.xhtml#afterword-top">后记 · 慢下来的读者</a>
        <ol>
          <li><a href="text/afterword.xhtml#reread">重读是一种方法</a></li>
        </ol>
      </li>
    </ol>
  </nav>
  <nav epub:type="landmarks" hidden="hidden">
    <h2>阅读导航</h2>
    <ol>
      <li><a epub:type="bodymatter" href="text/chapter-1.xhtml">正文开始</a></li>
    </ol>
  </nav>
</body>
</html>
`

const contentOpf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="${LANGUAGE}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:6f1c2c1e-6d0a-4b8e-9d2a-3f5c7a9b1e01</dc:identifier>
    <dc:title id="title">${TITLE}</dc:title>
    <dc:creator id="creator">${AUTHOR}</dc:creator>
    <dc:language>${LANGUAGE}</dc:language>
    <dc:description>一本关于阅读、页边批注与 AI 共读边界的小书。</dc:description>
    <meta property="dcterms:modified">${MODIFIED}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="preface" href="text/preface.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-1" href="text/chapter-1.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-2" href="text/chapter-2.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-3" href="text/chapter-3.xhtml" media-type="application/xhtml+xml"/>
    <item id="afterword" href="text/afterword.xhtml" media-type="application/xhtml+xml"/>
    <item id="colophon" href="text/colophon.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="preface"/>
    <itemref idref="chapter-1"/>
    <itemref idref="chapter-2"/>
    <itemref idref="chapter-3"/>
    <itemref idref="afterword"/>
    <itemref idref="colophon" linear="no"/>
  </spine>
</package>
`

const files = [
  ['OEBPS/content.opf', contentOpf],
  ['OEBPS/nav.xhtml', navXhtml],
  ['OEBPS/styles/book.css', CSS],
  ['OEBPS/text/preface.xhtml', preface],
  ['OEBPS/text/chapter-1.xhtml', chapter1],
  ['OEBPS/text/chapter-2.xhtml', chapter2],
  ['OEBPS/text/chapter-3.xhtml', chapter3],
  ['OEBPS/text/afterword.xhtml', afterword],
  ['OEBPS/text/colophon.xhtml', colophon],
]

const zip = new JSZip()
// EPUB OCF: "mimetype" must be the first entry and stored without compression.
zip.file('mimetype', 'application/epub+zip', { compression: 'STORE', date: FIXED_DATE })
zip.file('META-INF/container.xml', containerXml, { compression: 'DEFLATE', date: FIXED_DATE, createFolders: false })
for (const [name, content] of files) {
  zip.file(name, content, { compression: 'DEFLATE', date: FIXED_DATE, createFolders: false })
}

const buffer = await zip.generateAsync({
  type: 'nodebuffer',
  compression: 'DEFLATE',
  compressionOptions: { level: 9 },
  platform: 'UNIX',
  mimeType: 'application/epub+zip',
})

fs.mkdirSync(fixturesDir, { recursive: true })
fs.writeFileSync(outFile, buffer)

// --- sanity check of the generated archive --------------------------------
const firstSignature = buffer.readUInt32LE(0)
if (firstSignature !== 0x04034b50) throw new Error('generated EPUB does not start with a ZIP local file header')
const method = buffer.readUInt16LE(8)
const nameLength = buffer.readUInt16LE(26)
const extraLength = buffer.readUInt16LE(28)
const firstName = buffer.subarray(30, 30 + nameLength).toString('utf8')
if (firstName !== 'mimetype' || method !== 0) {
  throw new Error(`mimetype must be the first stored entry (got name=${firstName}, method=${method})`)
}
const stored = buffer.subarray(30 + nameLength + extraLength, 30 + nameLength + extraLength + 20).toString('utf8')
if (stored !== 'application/epub+zip') throw new Error('stored mimetype payload is wrong')

const plainTextLength = (s) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, '').length
console.log(`[make-fixtures] wrote ${path.relative(root, outFile)} (${buffer.length} bytes)`)
console.log(`[make-fixtures] mimetype first entry, stored (method=${method}) -> ${stored}`)
console.log(`[make-fixtures] chapters: preface ${plainTextLength(preface)}, ch1 ${plainTextLength(chapter1)}, ch2 ${plainTextLength(chapter2)}, ch3 ${plainTextLength(chapter3)}, afterword ${plainTextLength(afterword)}`)
