import { describe, expect, it } from 'vitest';
import {
  buildAgyPrompt,
  buildPriorConversationDigest,
  formatAskQuestionArgs,
  trailingUserMessages,
  trailingUserTexts,
} from './promptBuilder';

const IMG_1 = { type: 'image' as const, mimeType: 'image/png', data: 'img-data-1' };
const IMG_2 = { type: 'image' as const, mimeType: 'image/jpeg', data: 'img-data-2' };

describe('buildAgyPrompt', () => {
  it('orchestrator 提示词区分代码修改与主工作区 git 操作，放行 mcp_fynvra_git 与原生 git', () => {
    const blocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '请提交当前改动' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'orchestrator',
      isWorker: false,
      fynvraTools: ['dispatch_task', 'merge_worktree', 'git'],
    });
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    // 仍然严禁直接改写代码文件、执行非 Git 的构建/开发命令与原生子代理
    expect(text).toContain('Do NOT edit workspace code files directly');
    expect(text).toContain('run non-git build/dev shell commands');
    expect(text).toContain('invoke_subagent');
    expect(text).toContain('`mcp_fynvra_dispatch_task`');
    // 明确允许在主工作区使用 mcp_fynvra_git 或原生 git 命令
    expect(text).toContain('`mcp_fynvra_git` or native `git` shell commands');
    expect(text).toContain('`git commit`');
    expect(text).toContain('`mcp_fynvra_merge_worktree`');
    expect(text).toContain('never force-push');

    const groupBlocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '查看 git 状态' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'orchestrator',
      isWorker: false,
      isGroup: true,
      fynvraTools: ['dispatch_task', 'git'],
    });
    const groupText = groupBlocks[0]?.type === 'text' ? groupBlocks[0].text : '';
    expect(groupText).toContain('native shell commands are disabled in group sessions');
    expect(groupText).not.toContain('or native `git` shell commands');
  });

  it('readonly 角色提示词依然禁止所有文件编辑与 shell 命令', () => {
    const blocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '检查状态' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'readonly',
      isWorker: false,
      fynvraTools: [],
    });
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    expect(text).toContain('role tool policy is read-only');
    expect(text).toContain('do NOT edit files or run shell commands');
  });

  it('DEFAULT_INSTRUCTIONS、PLAN_INSTRUCTIONS 与 worker 提示词均明确禁止调用原生 ask_question', () => {
    const defaultBlocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '你好' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'all',
      isWorker: false,
    });
    const defaultText = defaultBlocks[0]?.type === 'text' ? defaultBlocks[0].text : '';
    expect(defaultText).toContain('NEVER call the native `ask_question` tool');
    expect(defaultText).toContain('plain Markdown text');

    const planBlocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '制定方案' }],
      interactionMode: 'plan',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'all',
      isWorker: false,
    });
    const planText = planBlocks[0]?.type === 'text' ? planBlocks[0].text : '';
    expect(planText).toContain('NEVER call the native `ask_question` tool');
    expect(planText).toContain('plain Markdown text');

    const workerBlocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '执行任务' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'all',
      isWorker: true,
      fynvraTools: ['ask_coordinator', 'report_done'],
    });
    const workerText = workerBlocks[0]?.type === 'text' ? workerBlocks[0].text : '';
    expect(workerText).toContain('NEVER call the native `ask_question` tool');
    expect(workerText).toContain('`mcp_fynvra_ask_coordinator`');
  });

  it('单条普通消息与斜杠命令保持原有格式兼容', () => {
    const slashBlocks = buildAgyPrompt({
      messages: [{ role: 'user', content: [{ type: 'text', text: '/status' }, IMG_1] }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: true,
      modelLabel: 'Gemini 4',
      roleTools: 'all',
      isWorker: false,
    });
    expect(slashBlocks).toEqual([{ type: 'text', text: '/status' }, IMG_1]);

    const singleBlocks = buildAgyPrompt({
      messages: [{ role: 'user', content: [{ type: 'text', text: '看下截图' }, IMG_1] }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: true,
      modelLabel: 'Gemini 4',
      roleTools: 'all',
      isWorker: false,
    });
    expect(singleBlocks).toHaveLength(3);
    expect(singleBlocks[0]?.type === 'text' && singleBlocks[0].text).toContain(
      '<user_request>\n看下截图\n</user_request>'
    );
    expect(singleBlocks[1]).toEqual(IMG_1);
    expect(singleBlocks[2]?.type === 'text' && singleBlocks[2].text).toContain('<runtime_info>');
  });

  it('trailingUserMessages 按时间正序收集尾部连续 user 消息并保留 trailingUserTexts 兼容', () => {
    const messages = [
      { role: 'user', content: '历史消息' },
      { role: 'assistant', content: '历史回复' },
      { role: 'user', content: '排队一' },
      { role: 'user', content: '排队二' },
    ];
    expect(trailingUserMessages(messages)).toEqual([
      { role: 'user', content: '排队一' },
      { role: 'user', content: '排队二' },
    ]);
    expect(trailingUserTexts(messages)).toEqual(['排队一', '排队二']);

    // 不含 assistant/toolResult 时按原序返回全部 user 消息
    expect(
      trailingUserTexts([
        { role: 'user', content: 'A' },
        { role: 'user', content: 'B' },
      ])
    ).toEqual(['A', 'B']);

    // 遇到 toolResult 时同样截断在 toolResult 之后
    expect(
      trailingUserTexts([
        { role: 'user', content: '首轮' },
        { role: 'toolResult', content: '工具结果' },
        { role: 'user', content: '续问' },
      ])
    ).toEqual(['续问']);
  });

  it('多条连续尾部 user 消息（各带图文）按顺序图文交错输出，且不误塞入 <prior_conversation>', () => {
    const blocks = buildAgyPrompt({
      messages: [
        { role: 'user', content: '前置对话问题' },
        { role: 'assistant', content: '前置对话回复' },
        { role: 'user', content: [{ type: 'text', text: '第一张报错图' }, IMG_1] },
        { role: 'user', content: [{ type: 'text', text: '第二张日志图' }, IMG_2] },
      ],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: true,
      includePriorHistory: true,
      modelLabel: 'Gemini 4',
      roleTools: 'all',
      isWorker: false,
    });

    // 预期：前缀段落(指令+历史) -> user1 text -> IMG_1 -> user2 text -> IMG_2 -> runtime_info
    expect(blocks).toHaveLength(6);
    const prefixText = blocks[0]?.type === 'text' ? blocks[0].text : '';
    expect(prefixText).toContain('<fynvra_instructions>');
    expect(prefixText).toContain('<prior_conversation>');
    expect(prefixText).toContain('前置对话问题');
    expect(prefixText).toContain('前置对话回复');
    // 尾部排队消息不得重复出现在 <prior_conversation> 中
    expect(prefixText).not.toContain('第一张报错图');
    expect(prefixText).not.toContain('第二张日志图');

    expect(blocks[1]).toEqual({
      type: 'text',
      text: '<user_request index="1" total="2">\n第一张报错图\n</user_request>',
    });
    expect(blocks[2]).toEqual(IMG_1);
    expect(blocks[3]).toEqual({
      type: 'text',
      text: '<user_request index="2" total="2">\n第二张日志图\n</user_request>',
    });
    expect(blocks[4]).toEqual(IMG_2);
    expect(blocks[5]?.type === 'text' && blocks[5].text).toContain('<runtime_info>');
  });

  it('无前缀段落时多条尾部 user 消息使用 [User message i/N] 并在纯图片消息时不附带多余空行', () => {
    const blocks = buildAgyPrompt({
      messages: [
        { role: 'user', content: [{ type: 'text', text: '先看第一张' }, IMG_1] },
        { role: 'user', content: [IMG_2] },
      ],
      interactionMode: 'default',
      includeInstructions: false,
      includeRuntimeInfo: false,
      includePriorHistory: false,
      modelLabel: 'Gemini 4',
      roleTools: 'all',
      isWorker: false,
    });

    expect(blocks).toEqual([
      { type: 'text', text: '[User message 1/2]\n先看第一张' },
      IMG_1,
      { type: 'text', text: '[User message 2/2]' },
      IMG_2,
    ]);
  });

  it('formatAskQuestionArgs 与 buildPriorConversationDigest 将历史 ask_question 工具调用写入 <prior_conversation>', () => {
    const formatted = formatAskQuestionArgs({
      questions: [
        {
          question: '请选择目标分支？',
          options: ['main', 'dev'],
          is_multi_select: false,
        },
        {
          question: '需要执行哪些检查？',
          options: ['typecheck', 'lint'],
          is_multi_select: true,
        },
      ],
    });
    expect(formatted).toContain('1. **请选择目标分支？**');
    expect(formatted).toContain('- main');
    expect(formatted).toContain('2. **需要执行哪些检查？**（可多选）');
    expect(formatted).toContain('- lint');

    const digest = buildPriorConversationDigest([
      { role: 'user', content: '帮我发布版本' },
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'call-ask-1',
            name: 'ask_question',
            arguments: {
              questions: [{ question: '要发布到哪个环境？', options: ['staging', 'prod'] }],
            },
          },
        ],
      },
      { role: 'toolResult', content: '' },
      { role: 'user', content: [{ type: 'text', text: '看这张配置图' }, IMG_1] },
      { role: 'user', content: '补充说明' },
    ]);

    expect(digest).toContain('<prior_conversation>');
    expect(digest).toContain('[user]: 帮我发布版本');
    expect(digest).toContain('[assistant]: **要发布到哪个环境？**');
    expect(digest).toContain('- staging');
    expect(digest).toContain('- prod');
    expect(digest).not.toContain('看这张配置图');
    expect(digest).not.toContain('补充说明');
  });
});
