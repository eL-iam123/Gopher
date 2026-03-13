const { GopherChatClient } = require('./gopherClient');
const {
  ensureSystemMessageFirst,
  extractCodeBlocks,
  extractPreferredCodeBlock,
  extractPreferredSnippet,
  findShellScaffoldIssues,
  findShellScriptIssues,
  isRunnableCommandLanguage,
  looksLikeIncompleteCodeResponse
} = require('./shared');

const ROUTING_MODES = new Set(['selected', 'dynamic', 'blend']);
const PERFORMANCE_MODES = new Set(['balanced', 'highSpeed', 'maxSpeed']);
const ANALYSIS_JSON_PATTERN = /\{[\s\S]*\}/;

class ModelEngine {
  constructor(client = new GopherChatClient()) {
    this.client = client;
    this.modelProfiles = [];
    this.availableModels = [];
    this.lastExecution = null;
  }

  async refreshModels(baseUrl, options = {}) {
    const rawModels = await this.client.listModelDetails(baseUrl, options);
    this.modelProfiles = rawModels.map((model) => profileModel(model));
    this.availableModels = this.modelProfiles.map((profile) => profile.name);
    return this.modelProfiles;
  }

  getAvailableModelNames() {
    return [...this.availableModels];
  }

  getLastExecution() {
    return this.lastExecution;
  }

  async execute(request, callbacks = {}) {
    const performanceMode = normalizePerformanceMode(request.performanceMode);
    const routingMode = getEffectiveRoutingMode(request.routingMode, performanceMode);
    const taskSignals = normalizeTaskSignals(request.taskSignals);

    // FAST PATH: Single call, no routing, no refinement.
    if (routingMode === 'selected') {
      const selectedAnalysis = applyPerformanceModeToAnalysis(this.classifyIntent(request.prompt, taskSignals), performanceMode);
      const selectedStages = [{
        role: 'generator',
        model: request.defaultModel
      }];
      const selectedPlan = {
        analysis: selectedAnalysis,
        routingMode: 'selected',
        stages: selectedStages,
        summary: summarizePlan('selected', selectedAnalysis, selectedStages),
        detail: summarizeRouteDetail(selectedAnalysis, selectedStages, {
          routeMode: 'selected',
          skipReason: 'selected model is pinned for this request'
        })
      };
      callbacks.onRoute?.({
        summary: selectedPlan.summary,
        detail: selectedPlan.detail,
        analysis: selectedAnalysis,
        stages: selectedStages
      });
      callbacks.onStatus?.(`Connecting to ${request.defaultModel}...`);
      const selectedResponse = await this.client.chat({
        baseUrl: request.baseUrl,
        model: request.defaultModel,
        messages: ensureSystemMessageFirst(request.messages),
        signal: request.signal,
        timeoutMs: request.timeoutMs,
        maxRetries: request.maxRetries,
        keepAlive: request.keepAlive,
        options: buildStageRequestOptions('generator', {
          ...request,
          needsCodeResponse: selectedAnalysis.needsCode
        }),
        autoContinueResponses: request.autoContinueResponses,
        maxContinuations: selectedAnalysis.needsCode
          ? getCodeAwareMaxContinuations(request.maxResponseContinuations)
          : request.maxResponseContinuations,
        preferCompleteCode: selectedAnalysis.needsCode,
        codeLanguageHint: inferResponseCodeLanguage(request.messages)
      }, callbacks);

      this.lastExecution = {
        analysis: selectedAnalysis,
        plan: selectedPlan,
        validation: this.validateResponse(selectedResponse, selectedAnalysis),
        attempts: [{
          attempt: 1,
          generatorModel: request.defaultModel,
          stages: selectedStages,
          validation: this.validateResponse(selectedResponse, selectedAnalysis)
        }],
        summary: selectedPlan.summary,
        detail: selectedPlan.detail
      };

      return selectedResponse;
    }

    // DYNAMIC PATH: Only if not in 'selected' mode
    if (!this.modelProfiles.length || request.forceRefresh) {
      await this.refreshModels(request.baseUrl, {
        timeoutMs: Math.min(request.timeoutMs ?? 300000, 15000),
        maxRetries: Math.min(request.maxRetries ?? 1, 1),
        signal: request.signal
      });
    }

    const analysis = applyPerformanceModeToAnalysis(
      await this.analyzeIntent({ ...request, performanceMode, taskSignals }, callbacks),
      performanceMode
    );
    const generatorCandidates = this.rankModels({
      analysis,
      role: 'generator',
      defaultModel: request.defaultModel,
      override: request.generatorModel,
      performanceMode,
      preferSmallerModels: request.preferSmallerModels,
      preferQuantizedModels: request.preferQuantizedModels
    });

    const attemptHistory = [];
    const usedGeneratorModels = new Set();
    const initialGenerator = (routingMode === 'selected' || analysis.source === 'heuristic')
      ? request.defaultModel
      : (generatorCandidates[0]?.name || request.defaultModel);
    let generatorModel = initialGenerator;
    let finalResponse = '';
    let finalPlan = null;
    let validation = { ok: true, reason: '' };
    let streamedFinalResponse = false;
    const maxEscalations = request.enableAutoEscalation ? Math.max(0, request.maxEscalations ?? 1) : 0;

    for (let attempt = 0; attempt <= maxEscalations; attempt += 1) {
      const plan = this.buildPlan({
        analysis,
        request,
        routingMode,
        generatorModel
      });
      finalPlan = plan;
      usedGeneratorModels.add(generatorModel);

      callbacks.onRoute?.({
        summary: plan.summary,
        detail: plan.detail,
        analysis,
        stages: plan.stages
      });

      const execution = await this.runPlan(plan, request, callbacks);
      finalResponse = execution.response;
      streamedFinalResponse = execution.streamed;
      validation = this.validateResponse(finalResponse, analysis);
      attemptHistory.push({
        attempt: attempt + 1,
        generatorModel,
        stages: plan.stages,
        validation
      });

      if (validation.ok) {
        break;
      }

      const nextGenerator = generatorCandidates.find((profile) => !usedGeneratorModels.has(profile.name))?.name;
      if (!nextGenerator) {
        break;
      }

      callbacks.onStatus?.(`Escalating to ${nextGenerator} because ${validation.reason}.`);
      generatorModel = nextGenerator;
    }

    this.lastExecution = {
      analysis,
      plan: finalPlan,
      validation,
      attempts: attemptHistory,
      summary: finalPlan?.summary ?? '',
      detail: finalPlan?.detail ?? ''
    };

    if (!streamedFinalResponse && finalResponse) {
      callbacks.onToken?.(finalResponse);
    }

    return finalResponse;
  }

  async analyzeIntent(request, callbacks = {}) {
    const fallback = this.classifyIntent(request.prompt, request.taskSignals);
    const routingMode = getEffectiveRoutingMode(request.routingMode, request.performanceMode);

    if (routingMode === 'selected' || this.availableModels.length <= 1) {
      return fallback;
    }

    const skipReason = shouldSkipRouter(request, fallback);
    if (skipReason) {
      callbacks.onStatus?.(`Fast path: ${skipReason}.`);
      return fallback;
    }

    const routerModel = this.selectStageModel({
      analysis: fallback,
      role: 'router',
      defaultModel: request.defaultModel,
      override: request.routerModel,
      performanceMode: request.performanceMode,
      preferSmallerModels: true,
      preferQuantizedModels: true
    });

    if (!routerModel) {
      return fallback;
    }

    callbacks.onStatus?.(`Coordinator analyzing intent with ${routerModel}...`);

    try {
      const raw = await this.client.chat(
        {
          baseUrl: request.baseUrl,
          model: routerModel,
          messages: buildRouterMessages(request.prompt, this.availableModels, request.taskSignals),
          signal: request.signal,
          timeoutMs: getStageTimeoutMs('router', request),
          maxRetries: 0,
          stream: false,
          keepAlive: request.keepAlive,
          options: buildStageRequestOptions('router', request)
        },
        {}
      );

      const routed = normalizeAnalysis(parseAnalysis(raw), {
        fallback,
        routerModel
      });
      if (routed.confidence + 0.05 < fallback.confidence) {
        return {
          ...fallback,
          source: `${fallback.source}:preferred`
        };
      }

      return routed;
    } catch {
      return fallback;
    }
  }

  classifyIntent(prompt, taskSignals = {}) {
    const trimmedPrompt = String(prompt || '').trim();
    const normalizedPrompt = trimmedPrompt.toLowerCase();
    const signals = normalizeTaskSignals(taskSignals);
    const simpleConversation = isSimpleConversationPrompt(trimmedPrompt);
    const shortTechnicalQuestion = isShortTechnicalQuestion(trimmedPrompt);
    const category = classifyCategory(normalizedPrompt, signals);
    const outputType = classifyOutputType(normalizedPrompt, category, signals);
    const scope = classifyScope(normalizedPrompt, signals);
    const complexity = simpleConversation ? 'low' : classifyComplexity(normalizedPrompt, signals, scope);
    const needsCode = outputType === 'code' || outputType === 'diff' || outputType === 'command'
      || (!simpleConversation && !shortTechnicalQuestion && (
        ['small_fix', 'testing', 'security'].includes(category)
        || /\b(write|implement|generate|create|refactor|fix|patch|code)\b/i.test(normalizedPrompt)
      ));
    const needsReview = !simpleConversation && !shortTechnicalQuestion && (
      outputType === 'review'
      || needsCode
      || category === 'security'
      || complexity === 'high'
      || signals.diagnosticsCount > 0
      || signals.hasTerminalFailure
    );
    const needsFinalizer = !simpleConversation
      && !shortTechnicalQuestion
      && (['architecture', 'documentation', 'explanation', 'general'].includes(category)
        || outputType === 'research');
    const confidence = estimateAnalysisConfidence({
      prompt: trimmedPrompt,
      category,
      outputType,
      scope,
      simpleConversation,
      shortTechnicalQuestion,
      signals
    });
    const reasoning = buildAnalysisReasoning({
      category,
      outputType,
      scope,
      signals,
      simpleConversation,
      shortTechnicalQuestion
    });

    return {
      category,
      complexity,
      outputType,
      scope,
      confidence,
      needsCode,
      needsReview,
      needsFinalizer,
      reasoning,
      source: 'heuristic'
    };
  }

  buildPlan({ analysis, request, routingMode, generatorModel }) {
    const stages = [];
    const performanceMode = normalizePerformanceMode(request.performanceMode);
    const normalizedMode = getEffectiveRoutingMode(routingMode, performanceMode);
    const effectiveAnalysis = normalizeLegacyAnalysis(
      applyPerformanceModeToAnalysis(analysis, performanceMode),
      analysis?.category || 'general'
    );
    const generator = generatorModel || this.selectStageModel({
      analysis: effectiveAnalysis,
      role: 'generator',
      defaultModel: request.defaultModel,
      override: request.generatorModel,
      performanceMode,
      preferSmallerModels: request.preferSmallerModels,
      preferQuantizedModels: request.preferQuantizedModels
    });

    stages.push({
      role: 'generator',
      model: generator
    });

    if (normalizedMode === 'blend') {
      const reviewer = effectiveAnalysis.needsReview
        ? this.selectStageModel({
            analysis: effectiveAnalysis,
            role: 'reviewer',
            defaultModel: request.defaultModel,
            override: request.reviewerModel,
            exclude: stages.map((stage) => stage.model),
            performanceMode,
            preferSmallerModels: request.preferSmallerModels,
            preferQuantizedModels: request.preferQuantizedModels
          })
        : null;

      if (reviewer) {
        stages.push({
          role: 'reviewer',
          model: reviewer
        });
      }

      const finalizer = effectiveAnalysis.needsFinalizer
        ? this.selectStageModel({
            analysis: effectiveAnalysis,
            role: 'finalizer',
            defaultModel: request.defaultModel,
            override: request.finalizerModel,
            exclude: stages.map((stage) => stage.model),
            performanceMode,
            preferSmallerModels: request.preferSmallerModels,
            preferQuantizedModels: request.preferQuantizedModels
          })
        : null;

      if (finalizer) {
        stages.push({
          role: 'finalizer',
          model: finalizer
        });
      }
    }

    return {
      analysis: effectiveAnalysis,
      routingMode: normalizedMode,
      stages,
      summary: summarizePlan(normalizedMode, effectiveAnalysis, stages),
      detail: summarizeRouteDetail(effectiveAnalysis, stages, {
        routeMode: normalizedMode
      })
    };
  }

  rankModels({
    analysis,
    category,
    role,
    defaultModel,
    override,
    exclude = [],
    performanceMode = 'balanced',
    preferSmallerModels = true,
    preferQuantizedModels = true
  }) {
    const excludedModels = new Set(exclude);
    const effectiveAnalysis = normalizeLegacyAnalysis(analysis, category);

    return this.modelProfiles
      .filter((profile) => !excludedModels.has(profile.name))
      .map((profile) => ({
        ...profile,
        score: scoreProfile(profile, effectiveAnalysis, role, defaultModel, override, {
          performanceMode,
          preferSmallerModels,
          preferQuantizedModels
        })
      }))
      .sort((left, right) => right.score - left.score);
  }

  selectStageModel({
    analysis,
    category,
    role,
    defaultModel,
    override,
    exclude = [],
    performanceMode = 'balanced',
    preferSmallerModels = true,
    preferQuantizedModels = true
  }) {
    if (override && !exclude.includes(override) && this.availableModels.includes(override)) {
      return override;
    }

    return this.rankModels({
      analysis,
      category,
      role,
      defaultModel,
      override,
      exclude,
      performanceMode,
      preferSmallerModels,
      preferQuantizedModels
    })[0]?.name || defaultModel;
  }

  pickInlineModel({ selectedModel, override, preferSelected = true } = {}) {
    if (override && this.availableModels.includes(override)) {
      return override;
    }

    if (preferSelected && selectedModel && this.availableModels.includes(selectedModel)) {
      return selectedModel;
    }

    return this.rankModels({
      analysis: {
        category: 'small_fix',
        complexity: 'low',
        outputType: 'code',
        scope: 'selection',
        confidence: 0.9,
        needsCode: true,
        needsReview: false,
        needsFinalizer: false,
        source: 'inline'
      },
      role: 'inline',
      defaultModel: selectedModel,
      override,
      performanceMode: 'highSpeed',
      preferSmallerModels: true,
      preferQuantizedModels: true
    })[0]?.name || selectedModel || this.availableModels[0] || '';
  }

  async runPlan(plan, request, callbacks) {
    let workingResponse = '';
    const shouldStreamOutput = !request.enableAutoEscalation && plan.stages.length === 1;

    for (let index = 0; index < plan.stages.length; index += 1) {
      const stage = plan.stages[index];
      const isLastStage = index === plan.stages.length - 1;
      const shouldStreamStage = stage.role === 'generator' && isLastStage && shouldStreamOutput;

      callbacks.onStatus?.(`${capitalize(stage.role)} using ${stage.model}...`);

      workingResponse = await this.client.chat(
        {
          baseUrl: request.baseUrl,
          model: stage.model,
          messages: buildStageMessages(stage.role, request, plan.analysis, workingResponse),
          signal: request.signal,
          timeoutMs: getStageTimeoutMs(stage.role, request),
          maxRetries: request.maxRetries,
          stream: shouldStreamStage,
          keepAlive: request.keepAlive,
          options: buildStageRequestOptions(stage.role, {
            ...request,
            needsCodeResponse: plan.analysis.needsCode
          }),
          autoContinueResponses: stage.role === 'generator' && !workingResponse
            ? request.autoContinueResponses
            : false,
          maxContinuations: stage.role === 'generator'
            ? (plan.analysis.needsCode
              ? getCodeAwareMaxContinuations(request.maxResponseContinuations)
              : request.maxResponseContinuations)
            : 0,
          preferCompleteCode: stage.role === 'generator' && plan.analysis.needsCode,
          codeLanguageHint: inferResponseCodeLanguage(request.messages)
        },
        shouldStreamStage
          ? callbacks
          : {
              onStatus: () => {}
            }
      );
    }

    return {
      response: workingResponse,
      streamed: shouldStreamOutput
    };
  }

  validateResponse(response, analysis) {
    const normalized = String(response || '').trim();

    if (!normalized) {
      return {
        ok: false,
        reason: 'the response was empty'
      };
    }

    if (/\b(i cannot|i can't|i do not have enough context|need more context)\b/i.test(normalized)) {
      return {
        ok: false,
        reason: 'the response deferred instead of solving the task'
      };
    }

    if (analysis.needsCode) {
      const codeBlocks = extractCodeBlocks(normalized);
      const preferredBlock = extractPreferredCodeBlock(normalized);
      const snippet = extractPreferredSnippet(normalized).trim();
      if (!/```/.test(normalized)) {
        return {
          ok: false,
          reason: 'the response did not include a code block'
        };
      }

      if (snippet.length < 12) {
        return {
          ok: false,
          reason: 'the code suggestion was too small to trust'
        };
      }

      if (looksLikeIncompleteCodeResponse(normalized, inferResponseCodeLanguage([{ role: 'assistant', content: normalized }]))) {
        return {
          ok: false,
          reason: 'the code response appears to be incomplete'
        };
      }

      if ((analysis.outputType === 'command' || isRunnableCommandLanguage(preferredBlock?.language))
        && findShellScaffoldIssues(preferredBlock?.content || normalized).length) {
        return {
          ok: false,
          reason: 'the shell scaffold tries to create file-like paths with mkdir'
        };
      }

      if (isRunnableCommandLanguage(preferredBlock?.language)) {
        const shellIssues = findShellScriptIssues(preferredBlock?.content || normalized);
        if (shellIssues.length) {
          return {
            ok: false,
            reason: describeShellIssue(shellIssues[0])
          };
        }

        if (analysis.outputType === 'code' && codeBlocks.length !== 1) {
          return {
            ok: false,
            reason: 'the shell script response contained multiple fenced blocks'
          };
        }
      }
    } else if (analysis.complexity === 'high' && normalized.length < 120) {
      return {
        ok: false,
        reason: 'the response was too short for a complex request'
      };
    }

    return {
      ok: true,
      reason: ''
    };
  }
}

function buildRouterMessages(prompt, availableModels, taskSignals = {}) {
  const serializedSignals = serializeTaskSignals(taskSignals);
  return [
    {
      role: 'system',
      content: [
        'You are a model-routing coordinator for a local coding agent.',
        'Classify the request and return strict JSON only.',
        'Schema:',
        '{"category":"small_fix|architecture|security|testing|documentation|explanation|general","complexity":"low|medium|high","outputType":"code|explanation|review|research|command|diff","scope":"selection|file|workspace|terminal|general","needsCode":true|false,"needsReview":true|false,"needsFinalizer":true|false,"confidence":0.0,"reasoning":"short reason"}',
        'Prefer "small_fix" for implementation, bugfixes, refactors, or code generation.',
        'Requests to write a script or file should use outputType "code", not "command".',
        'Use outputType "command" only when the user is explicitly asking for terminal commands to run.',
        'Prefer "architecture" for design or tradeoff questions.',
        'Prefer "security" for audits, vulnerabilities, secrets, auth, or hardening.',
        'Prefer "testing" for test generation or test debugging.',
        'Prefer "documentation" for docs, comments, or explanation meant for readers.',
        'Use the provided task signals to detect whether the request is about a selection, active file, terminal failure, or workspace-wide research.'
      ].join('\n')
    },
    {
      role: 'user',
      content: [
        `Available local models:\n${availableModels.join('\n')}`,
        serializedSignals ? `Task signals:\n${serializedSignals}` : '',
        `User request:\n${prompt}`
      ].filter(Boolean).join('\n\n')
    }
  ];
}

function buildStageMessages(role, request, analysis, workingResponse) {
  if (role === 'generator') {
    const generatorMessages = ensureSystemMessageFirst(request.messages);
    const shellInstruction = buildShellScriptInstruction(request, analysis);
    if (!shellInstruction) {
      return generatorMessages;
    }

    return ensureSystemMessageFirst([
      ...generatorMessages,
      {
        role: 'system',
        content: shellInstruction
      }
    ]);
  }

  if (role === 'reviewer') {
    return [
      {
        role: 'system',
        content: [
          'You are a senior code reviewer.',
          'Improve the draft so it better satisfies the request.',
          'Fix correctness issues, tighten edge cases, and preserve intent.',
          analysis.needsCode
            ? 'Return the revised answer with a fenced code block when code is part of the answer.'
            : 'Return a sharper, more reliable final answer.'
        ].join(' ')
      },
      {
        role: 'user',
        content: [
          `Original user request:\n${request.prompt}`,
          '',
          `Draft response:\n${workingResponse}`
        ].join('\n')
      }
    ];
  }

  return [
    {
      role: 'system',
      content: [
        'You are the finalizer in a local coding-agent workflow.',
        'Preserve technical correctness while polishing structure, clarity, and completeness.',
        analysis.needsCode
          ? 'Keep the best code block intact and add only concise supporting explanation around it.'
          : 'Produce a clean final answer suitable to show directly to the user.'
      ].join(' ')
    },
    {
      role: 'user',
      content: [
        `Original user request:\n${request.prompt}`,
        '',
        `Candidate response:\n${workingResponse}`
      ].join('\n')
    }
  ];
}

function parseAnalysis(raw) {
  const match = String(raw || '').match(ANALYSIS_JSON_PATTERN);
  if (!match) {
    return null;
  }

  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

function normalizeAnalysis(parsed, { fallback, routerModel }) {
  if (!parsed || typeof parsed !== 'object') {
    return fallback;
  }

  return {
    category: normalizeCategory(parsed.category) || fallback.category,
    complexity: normalizeComplexity(parsed.complexity) || fallback.complexity,
    outputType: normalizeOutputType(parsed.outputType) || fallback.outputType,
    scope: normalizeScope(parsed.scope) || fallback.scope,
    confidence: normalizeConfidence(parsed.confidence, fallback.confidence),
    needsCode: typeof parsed.needsCode === 'boolean' ? parsed.needsCode : fallback.needsCode,
    needsReview: typeof parsed.needsReview === 'boolean' ? parsed.needsReview : fallback.needsReview,
    needsFinalizer: typeof parsed.needsFinalizer === 'boolean' ? parsed.needsFinalizer : fallback.needsFinalizer,
    reasoning: String(parsed.reasoning || '').trim() || fallback.reasoning,
    source: `router:${routerModel}`
  };
}

function profileModel(model) {
  const details = model?.details ?? {};
  const name = String(model?.name || '');
  const loweredName = name.toLowerCase();
  const familyNames = [
    details.family,
    ...(Array.isArray(details.families) ? details.families : [])
  ]
    .filter(Boolean)
    .map((value) => String(value).toLowerCase());
  const parameterSize = parseParameterSize(details.parameter_size || loweredName);
  const quantizationLevel = String(details.quantization_level || extractQuantization(loweredName)).toLowerCase();

  const profile = {
    raw: model,
    name,
    families: familyNames,
    parameterSize,
    quantizationLevel,
    quantizationScore: scoreQuantization(quantizationLevel),
    speedScore: 0,
    codeScore: 0,
    reasoningScore: 0,
    securityScore: 0,
    reviewScore: 0,
    finalizerScore: 0
  };

  if (parameterSize && parameterSize <= 2) {
    profile.speedScore += 4;
  } else if (parameterSize && parameterSize <= 4) {
    profile.speedScore += 2;
  } else if (parameterSize && parameterSize >= 14) {
    profile.reasoningScore += 2;
    profile.finalizerScore += 1;
  }

  if (matchesAny(loweredName, ['tinyllama', '0.5b', '1b', 'phi3:mini', 'gemma2:2b', 'llama3.2:1b'])) {
    profile.speedScore += 5;
  }

  if (matchesAny(loweredName, ['coder', 'codellama', 'deepseek-coder', 'starcoder', 'codegemma'])) {
    profile.codeScore += 7;
    profile.reviewScore += 3;
  }

  if (matchesAny(loweredName, ['llama3.1', 'llama3.2', 'llama3.3', 'mistral', 'mixtral', 'deepseek-r1', 'qwq', 'qwen2.5', 'qwen3'])) {
    profile.reasoningScore += 6;
    profile.finalizerScore += 4;
    profile.reviewScore += 2;
  }

  if (matchesAny(loweredName, ['security', 'guard', 'audit'])) {
    profile.securityScore += 7;
  }

  if (profile.codeScore > 0 && profile.reasoningScore > 0) {
    profile.reviewScore += 2;
  }

  if (familyNames.some((family) => family.includes('qwen') || family.includes('llama') || family.includes('mistral'))) {
    profile.finalizerScore += 1;
  }

  return profile;
}

function scoreProfile(profile, analysis, role, defaultModel, override, options = {}) {
  if (override && profile.name === override) {
    return 1000;
  }

  const normalizedAnalysis = normalizeLegacyAnalysis(analysis);
  const weights = getRoleWeights(role, normalizedAnalysis);
  let score = 0;

  score += profile.speedScore * weights.speed;
  score += profile.codeScore * weights.code;
  score += profile.reasoningScore * weights.reasoning;
  score += profile.securityScore * weights.security;
  score += profile.reviewScore * weights.review;
  score += profile.finalizerScore * weights.finalizer;
  score += profile.quantizationScore * (options.preferQuantizedModels === false ? 0 : weights.quantization);

  if (profile.name === defaultModel) {
    score += 3;
    if (normalizedAnalysis.confidence < 0.58) {
      score += 8;
    }
  }

  score += Math.min(profile.parameterSize || 0, 32) * (options.preferSmallerModels === false ? 0 : weights.size);

  if (role === 'inline' && profile.codeScore === 0) {
    score -= 30;
    if (profile.reasoningScore < 4) {
      score -= 20;
    }
  }

  if (role === 'generator' && ['small_fix', 'testing', 'security'].includes(normalizedAnalysis.category) && profile.codeScore === 0) {
    score -= 25;
    if (profile.reasoningScore < 4) {
      score -= 20;
    }
  }

  if (normalizedAnalysis.outputType === 'command' && profile.speedScore < 3) {
    score -= 8;
  }

  if (normalizedAnalysis.scope === 'workspace' && profile.reasoningScore < 5) {
    score -= 8;
  }

  if (normalizedAnalysis.scope === 'terminal' && profile.reviewScore < 3) {
    score -= 6;
  }

  if (options.performanceMode === 'highSpeed' || options.performanceMode === 'maxSpeed') {
    score += profile.speedScore * 1.5;
    score += profile.quantizationScore * 1.5;
    score -= Math.min(profile.parameterSize || 0, 32) * 0.8;
  }

  if (options.performanceMode === 'maxSpeed') {
    score += profile.speedScore * 2.5;
    score += profile.quantizationScore * 2;
    score -= Math.min(profile.parameterSize || 0, 32) * 1.4;
    if (profile.parameterSize >= 8) {
      score -= 10;
    }
    if (role !== 'router' && profile.parameterSize >= 14) {
      score -= 12;
    }
  }

  return score;
}

function getRoleWeights(role, analysis) {
  const category = analysis.category;
  let weights;
  if (role === 'inline') {
    weights = {
      speed: 6,
      code: 7,
      reasoning: 1.5,
      security: 0,
      review: 0,
      finalizer: 0,
      size: -0.9,
      quantization: 2.5
    };
  } else if (role === 'router') {
    weights = {
      speed: 7,
      code: 0,
      reasoning: 4,
      security: 1,
      review: 0,
      finalizer: 0,
      size: -1.2,
      quantization: 3
    };
  } else if (role === 'reviewer') {
    weights = {
      speed: 0.5,
      code: 4,
      reasoning: 4,
      security: category === 'security' ? 5 : 1,
      review: 6,
      finalizer: 1,
      size: -0.1,
      quantization: 0.8
    };
  } else if (role === 'finalizer') {
    weights = {
      speed: 1,
      code: category === 'small_fix' || category === 'testing' ? 2 : 0,
      reasoning: 4,
      security: 1,
      review: 1,
      finalizer: 7,
      size: -0.05,
      quantization: 0.5
    };
  } else {
    switch (category) {
      case 'small_fix':
        weights = { speed: 2.5, code: 7, reasoning: 3, security: 1, review: 1, finalizer: 0, size: -0.45, quantization: 1.8 };
        break;
      case 'architecture':
        weights = { speed: 1, code: 1, reasoning: 7, security: 1, review: 1, finalizer: 4, size: -0.05, quantization: 0.8 };
        break;
      case 'security':
        weights = { speed: 1, code: 4, reasoning: 5, security: 7, review: 3, finalizer: 1, size: -0.1, quantization: 1 };
        break;
      case 'testing':
        weights = { speed: 1, code: 6, reasoning: 4, security: 1, review: 2, finalizer: 0, size: -0.3, quantization: 1.4 };
        break;
      case 'documentation':
        weights = { speed: 1, code: 1, reasoning: 4, security: 0, review: 1, finalizer: 6, size: -0.15, quantization: 0.6 };
        break;
      case 'explanation':
        weights = { speed: 1, code: 1, reasoning: 6, security: 0, review: 1, finalizer: 5, size: -0.05, quantization: 0.5 };
        break;
      default:
        weights = { speed: 1.5, code: 3, reasoning: 5, security: 1, review: 2, finalizer: 3, size: -0.15, quantization: 0.8 };
        break;
    }
  }

  if (analysis.outputType === 'code' || analysis.needsCode) {
    weights.code += 2;
    weights.reasoning += 0.5;
  }

  if (analysis.outputType === 'command') {
    weights.speed += 1.5;
    weights.code += 2;
    weights.finalizer = Math.max(0, weights.finalizer - 1);
  }

  if (analysis.outputType === 'explanation' || analysis.outputType === 'research') {
    weights.reasoning += 1.5;
    weights.finalizer += 1;
  }

  if (analysis.scope === 'selection') {
    weights.speed += 1;
    weights.code += 1;
  }

  if (analysis.scope === 'workspace' || analysis.scope === 'research') {
    weights.reasoning += 2;
    weights.review += 1;
    weights.size += 0.25;
  }

  if (analysis.scope === 'terminal') {
    weights.review += 2;
    weights.reasoning += 1.5;
  }

  if (analysis.complexity === 'high') {
    weights.reasoning += 2;
    weights.review += 1;
    weights.finalizer += 1;
    weights.size += 0.15;
  } else if (analysis.complexity === 'low') {
    weights.speed += 0.75;
    weights.size -= 0.1;
  }

  return weights;
}

function classifyCategory(prompt, signals = {}) {
  if (isSimpleConversationPrompt(prompt)) {
    return 'general';
  }
  if (signals.hasTerminalFailure || /\b(stack trace|traceback|failing test|build failed|terminal output)\b/i.test(prompt)) {
    if (/\b(test|spec|coverage|jest|vitest|pytest)\b/i.test(prompt)) {
      return 'testing';
    }
    return 'small_fix';
  }
  if (/\b(security|vulnerability|vulnerab|audit|secret|token|auth|permission|xss|csrf|sql injection)\b/i.test(prompt)) {
    return 'security';
  }
  if (/\b(architecture|design|trade-?off|approach|system design|scalability|workflow)\b/i.test(prompt)) {
    return 'architecture';
  }
  if (/\b(test|unit test|integration test|spec|jest|vitest|pytest|coverage)\b/i.test(prompt)) {
    return 'testing';
  }
  if (/\b(document|docs|documentation|comment|jsdoc|readme)\b/i.test(prompt)) {
    return 'documentation';
  }
  if (/\b(explain|what does|how does|walk me through|describe|what is|what are|why does|why is|how do i|help me understand)\b/i.test(prompt)) {
    return 'explanation';
  }
  if (/\b(refactor|rewrite|fix|patch|implement|build|change|update|generate|create|bug)\b/i.test(prompt)) {
    return 'small_fix';
  }
  return 'general';
}

function classifyComplexity(prompt, signals = {}, scope = 'general') {
  if (scope === 'workspace' || signals.hasResearchPack) {
    return 'high';
  }

  if (signals.diagnosticsCount >= 4 || prompt.length > 280 || /\b(architecture|migrate|redesign|multi-step|workflow|end-to-end|distributed|system)\b/i.test(prompt)) {
    return 'high';
  }

  if (signals.hasTerminalFailure || signals.diagnosticsCount > 0 || prompt.length > 120 || /\b(refactor|optimize|review|audit|debug|investigate)\b/i.test(prompt)) {
    return 'medium';
  }

  return 'low';
}

function summarizePlan(routingMode, analysis, stages) {
  const stageSummary = stages.map((stage) => stage.model).join(' -> ');
  return `${routingMode} -> ${stageSummary}`;
}

function normalizeRoutingMode(value) {
  const normalizedValue = String(value || '').toLowerCase();
  return ROUTING_MODES.has(normalizedValue) ? normalizedValue : 'blend';
}

function normalizePerformanceMode(value) {
  const normalizedValue = String(value || '').trim().toLowerCase();
  if (normalizedValue === 'highspeed') {
    return 'highSpeed';
  }
  if (normalizedValue === 'maxspeed') {
    return 'maxSpeed';
  }
  return PERFORMANCE_MODES.has(value) ? value : 'balanced';
}

function getEffectiveRoutingMode(routingMode, performanceMode) {
  const normalizedRoutingMode = normalizeRoutingMode(routingMode);
  if (normalizePerformanceMode(performanceMode) === 'maxSpeed' && normalizedRoutingMode === 'blend') {
    return 'dynamic';
  }

  return normalizedRoutingMode;
}

function normalizeCategory(value) {
  const normalizedValue = String(value || '').toLowerCase();
  return [
    'small_fix',
    'architecture',
    'security',
    'testing',
    'documentation',
    'explanation',
    'general'
  ].includes(normalizedValue)
    ? normalizedValue
    : '';
}

function normalizeComplexity(value) {
  const normalizedValue = String(value || '').toLowerCase();
  return ['low', 'medium', 'high'].includes(normalizedValue) ? normalizedValue : '';
}

function normalizeOutputType(value) {
  const normalizedValue = String(value || '').toLowerCase();
  return ['code', 'explanation', 'review', 'research', 'command', 'diff'].includes(normalizedValue) ? normalizedValue : '';
}

function normalizeScope(value) {
  const normalizedValue = String(value || '').toLowerCase();
  return ['selection', 'file', 'workspace', 'terminal', 'general'].includes(normalizedValue) ? normalizedValue : '';
}

function normalizeConfidence(value, fallback = 0.5) {
  const normalized = Number(value);
  if (!Number.isFinite(normalized)) {
    return clampConfidence(fallback);
  }

  return clampConfidence(normalized);
}

function normalizeLegacyAnalysis(analysis, category = 'general') {
  if (analysis && typeof analysis === 'object') {
    return {
      category: normalizeCategory(analysis.category) || category || 'general',
      complexity: normalizeComplexity(analysis.complexity) || 'medium',
      outputType: normalizeOutputType(analysis.outputType) || (analysis.needsCode ? 'code' : 'explanation'),
      scope: normalizeScope(analysis.scope) || 'general',
      confidence: normalizeConfidence(analysis.confidence, 0.6),
      needsCode: Boolean(analysis.needsCode),
      needsReview: Boolean(analysis.needsReview),
      needsFinalizer: Boolean(analysis.needsFinalizer),
      reasoning: String(analysis.reasoning || '').trim(),
      source: String(analysis.source || 'heuristic')
    };
  }

  return {
    category: normalizeCategory(category) || 'general',
    complexity: 'medium',
    outputType: ['small_fix', 'testing', 'security'].includes(category) ? 'code' : 'explanation',
    scope: 'general',
    confidence: 0.6,
    needsCode: ['small_fix', 'testing', 'security'].includes(category),
    needsReview: false,
    needsFinalizer: false,
    reasoning: '',
    source: 'heuristic'
  };
}

function classifyOutputType(prompt, category, signals = {}) {
  if (signals.hasTerminalFailure) {
    return /\b(explain|why|what|fix|debug|investigate)\b/i.test(prompt) ? 'review' : 'command';
  }

  if (isScriptFileRequest(prompt)) {
    return 'code';
  }

  if (isShellCommandRequest(prompt)) {
    return /\b(explain|why|what|fix|debug|investigate)\b/i.test(prompt) ? 'review' : 'command';
  }

  if (signals.hasResearchPack || /\b(research|map out|where is|where are|which files|trace the flow)\b/i.test(prompt)) {
    return 'research';
  }

  if (/\b(diff|patch|minimal change)\b/i.test(prompt)) {
    return 'diff';
  }

  if (/\b(review|audit|inspect|look for issues)\b/i.test(prompt)) {
    return 'review';
  }

  if (['small_fix', 'testing', 'security'].includes(category) || signals.hasSelection) {
    return 'code';
  }

  return 'explanation';
}

function isScriptFileRequest(prompt) {
  const normalized = String(prompt || '').trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  const asksForArtifact = /\b(create|make|write|generate|build|draft|produce|return)\b/.test(normalized)
    || /\bcan you\b/.test(normalized);
  const mentionsFileOrScript = /\b(script|shell script|bash script|sh script|python script|file|module|config|dockerfile|readme)\b/.test(normalized)
    || /\b[a-z0-9._-]+\.(?:sh|bash|zsh|ps1|py|js|ts|tsx|jsx|json|ya?ml|toml|ini|cfg|conf|md|txt|sql)\b/.test(normalized);
  const asksForCommands = /\b(commands?|steps?|terminal commands?|cli commands?|run (?:this|these)|what should i run|how do i run)\b/.test(normalized);

  return asksForArtifact && mentionsFileOrScript && !asksForCommands;
}

function isShellCommandRequest(prompt) {
  const normalized = String(prompt || '').trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  return /\b(command|commands|terminal|cli|run this|run these|shell command|bash command|powershell command)\b/.test(normalized);
}

function classifyScope(prompt, signals = {}) {
  if (signals.hasTerminalFailure) {
    return 'terminal';
  }

  if (signals.workspaceScopedPrompt || /\b(workspace|repo|repository|project|codebase|across files|multiple files|system)\b/i.test(prompt)) {
    return 'workspace';
  }

  if (signals.hasResearchPack) {
    return 'workspace';
  }

  if (signals.hasSelection) {
    return 'selection';
  }

  if (signals.hasEditor) {
    return 'file';
  }

  return 'general';
}

function estimateAnalysisConfidence({ prompt, category, outputType, scope, simpleConversation, shortTechnicalQuestion, signals }) {
  let confidence = 0.42;

  if (simpleConversation || shortTechnicalQuestion) {
    confidence += 0.22;
  }

  if (category !== 'general') {
    confidence += 0.12;
  }

  if (outputType === 'code' || outputType === 'review') {
    confidence += 0.08;
  }

  if (scope === 'selection' && signals.hasSelection) {
    confidence += 0.18;
  }

  if (scope === 'terminal' && signals.hasTerminalFailure) {
    confidence += 0.18;
  }

  if (scope === 'workspace' && (signals.workspaceScopedPrompt || signals.hasResearchPack)) {
    confidence += 0.14;
  }

  if (signals.diagnosticsCount > 0 && (category === 'small_fix' || category === 'testing' || category === 'security')) {
    confidence += 0.08;
  }

  if (!prompt || prompt.length < 8) {
    confidence -= 0.08;
  }

  return clampConfidence(confidence);
}

function buildAnalysisReasoning({ category, outputType, scope, signals, simpleConversation, shortTechnicalQuestion }) {
  const reasons = [];

  if (simpleConversation) {
    reasons.push('simple conversational prompt');
  }
  if (shortTechnicalQuestion) {
    reasons.push('short technical question');
  }
  if (signals.hasSelection) {
    reasons.push('active selection');
  }
  if (signals.hasTerminalFailure) {
    reasons.push('terminal failure');
  }
  if (signals.diagnosticsCount > 0) {
    reasons.push(`${signals.diagnosticsCount} diagnostics`);
  }
  if (signals.hasResearchPack) {
    reasons.push('pinned research pack');
  }
  if (signals.workspaceScopedPrompt) {
    reasons.push('workspace-wide prompt');
  }
  reasons.push(`${category} -> ${outputType} in ${scope} scope`);

  return reasons.slice(0, 4).join(', ');
}

function summarizeRouteDetail(analysis, stages, options = {}) {
  const parts = [
    `task ${analysis.category}`,
    `output ${analysis.outputType}`,
    `scope ${analysis.scope}`,
    `confidence ${Math.round(clampConfidence(analysis.confidence) * 100)}%`
  ];

  if (analysis.source) {
    parts.push(`source ${analysis.source}`);
  }

  if (options.skipReason) {
    parts.push(options.skipReason);
  } else if (analysis.reasoning) {
    parts.push(analysis.reasoning);
  }

  if (stages.length > 1) {
    parts.push(`${stages.length} stages`);
  }

  return parts.join(' | ');
}

function serializeTaskSignals(taskSignals = {}) {
  const signals = normalizeTaskSignals(taskSignals);
  const entries = [
    signals.hasEditor ? `activeEditor: yes (${signals.languageId || 'unknown'})` : '',
    signals.hasSelection ? `selectionChars: ${signals.selectionLength}` : '',
    signals.diagnosticsCount > 0 ? `diagnostics: ${signals.diagnosticsCount}` : '',
    signals.hasTerminalFailure ? 'terminalFailure: yes' : '',
    signals.hasResearchPack ? 'researchPack: yes' : '',
    signals.workspaceScopedPrompt ? 'workspacePrompt: yes' : ''
  ].filter(Boolean);

  return entries.join('\n');
}

function normalizeTaskSignals(taskSignals = {}) {
  if (!taskSignals || typeof taskSignals !== 'object') {
    return {
      hasEditor: false,
      hasSelection: false,
      selectionLength: 0,
      languageId: '',
      diagnosticsCount: 0,
      hasTerminalFailure: false,
      hasResearchPack: false,
      workspaceScopedPrompt: false
    };
  }

  return {
    hasEditor: Boolean(taskSignals.hasEditor),
    hasSelection: Boolean(taskSignals.hasSelection),
    selectionLength: Math.max(0, Number(taskSignals.selectionLength) || 0),
    languageId: String(taskSignals.languageId || '').trim().toLowerCase(),
    diagnosticsCount: Math.max(0, Number(taskSignals.diagnosticsCount) || 0),
    hasTerminalFailure: Boolean(taskSignals.hasTerminalFailure),
    hasResearchPack: Boolean(taskSignals.hasResearchPack),
    workspaceScopedPrompt: Boolean(taskSignals.workspaceScopedPrompt)
  };
}

function clampConfidence(value) {
  const normalized = Number(value);
  if (!Number.isFinite(normalized)) {
    return 0.5;
  }

  return Math.max(0.05, Math.min(normalized, 0.98));
}

function parseParameterSize(value) {
  const match = String(value || '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*b/);
  return match ? Number(match[1]) : 0;
}

function extractQuantization(value) {
  const match = String(value || '').toLowerCase().match(/(?:^|[^a-z0-9])(iq?\d(?:_[a-z0-9]+)?|q\d(?:_[a-z0-9]+)?|fp16|f16)(?:$|[^a-z0-9])/i);
  return match ? match[1] : '';
}

function scoreQuantization(value) {
  const normalized = String(value || '').toLowerCase();

  if (!normalized) {
    return 0;
  }

  if (normalized.startsWith('q2') || normalized.startsWith('iq2')) {
    return 5;
  }
  if (normalized.startsWith('q3') || normalized.startsWith('iq3')) {
    return 4;
  }
  if (normalized.startsWith('q4') || normalized.startsWith('iq4')) {
    return 3;
  }
  if (normalized.startsWith('q5')) {
    return 2;
  }
  if (normalized.startsWith('q6')) {
    return 1;
  }
  if (normalized.startsWith('q8') || normalized === 'fp16' || normalized === 'f16') {
    return -1;
  }

  return 0;
}

function shouldSkipRouter(request, fallbackAnalysis) {
  const performanceMode = normalizePerformanceMode(request.performanceMode);
  const normalizedPrompt = String(request.prompt || '').trim();
  const promptLength = normalizedPrompt.length;
  const fastPathPromptChars = Math.max(0, Number(request.fastPathPromptChars) || 0);
  const simpleConversation = isSimpleConversationPrompt(normalizedPrompt);
  const shortTechnicalQuestion = isShortTechnicalQuestion(normalizedPrompt);
  const prefersFastPath = performanceMode === 'highSpeed' || performanceMode === 'maxSpeed';
  const signals = normalizeTaskSignals(request.taskSignals);

  if (prefersFastPath && (simpleConversation || shortTechnicalQuestion)) {
    return 'short request, skipping coordinator';
  }

  if (prefersFastPath && fallbackAnalysis.needsCode && signals.hasSelection && fallbackAnalysis.confidence >= 0.72) {
    return 'selection-focused code request is already clear';
  }

  if (prefersFastPath && signals.hasTerminalFailure && fallbackAnalysis.confidence >= 0.68) {
    return 'terminal-debug request is already clear';
  }

  if (performanceMode === 'maxSpeed') {
    if (promptLength <= Math.max(fastPathPromptChars * 4, 80)) {
      return 'max-speed fast path';
    }

    if (fallbackAnalysis
      && fallbackAnalysis.category !== 'architecture'
      && fallbackAnalysis.category !== 'security'
      && fallbackAnalysis.complexity !== 'high'
      && fallbackAnalysis.confidence >= 0.64) {
      return 'heuristics are confident enough';
    }
  }

  if (performanceMode !== 'highSpeed') {
    return '';
  }

  if (promptLength <= Math.max(fastPathPromptChars * 2, 48)) {
    return 'high-speed short prompt fast path';
  }

  return (
    fallbackAnalysis
    && fallbackAnalysis.complexity === 'low'
    && fallbackAnalysis.category !== 'architecture'
    && fallbackAnalysis.category !== 'security'
    && promptLength <= Math.max(fastPathPromptChars * 3, 96)
  )
    ? 'high-speed heuristic route'
    : '';
}

function buildStageRequestOptions(role, request) {
  const performanceMode = normalizePerformanceMode(request.performanceMode);
  const baseOptions = {
    ...(request.ollamaOptions || {})
  };

  if (role === 'router') {
    return {
      ...baseOptions,
      num_predict: Math.min(baseOptions.num_predict ?? 96, 96),
      num_ctx: Math.min(baseOptions.num_ctx ?? 2048, 2048),
      stop: []
    };
  }

  if (performanceMode === 'maxSpeed' && role === 'generator') {
    const maxPredict = request.needsCodeResponse ? 768 : 512;
    return {
      ...baseOptions,
      num_predict: request.needsCodeResponse
        ? maxPredict
        : Math.min(baseOptions.num_predict ?? maxPredict, maxPredict),
      num_ctx: Math.min(baseOptions.num_ctx ?? 2048, 2048)
    };
  }

  if (role === 'reviewer' || role === 'finalizer') {
    return {
      ...baseOptions,
      num_predict: Math.min(baseOptions.num_predict ?? 384, performanceMode === 'maxSpeed' ? 192 : 384),
      num_ctx: Math.min(baseOptions.num_ctx ?? 4096, performanceMode === 'maxSpeed' ? 1536 : 4096)
    };
  }

  return baseOptions;
}

function getStageTimeoutMs(role, request) {
  if (role === 'router') {
    return Math.min(request.timeoutMs ?? 300000, request.routerTimeoutMs ?? 20000);
  }

  if (role === 'reviewer' || role === 'finalizer') {
    return Math.min(request.timeoutMs ?? 300000, request.secondaryStageTimeoutMs ?? 45000);
  }

  return request.timeoutMs;
}

function applyPerformanceModeToAnalysis(analysis, performanceMode) {
  if (!analysis || typeof analysis !== 'object') {
    return analysis;
  }

  const normalizedPerformanceMode = normalizePerformanceMode(performanceMode);
  if (normalizedPerformanceMode !== 'maxSpeed') {
    return analysis;
  }

  return {
    ...analysis,
    needsReview: false,
    needsFinalizer: false
  };
}

function matchesAny(value, needles) {
  return needles.some((needle) => value.includes(needle));
}

function isSimpleConversationPrompt(prompt) {
  const normalized = String(prompt || '').trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  return /^(?:hi|hello|hey|yo|sup|howdy|good (?:morning|afternoon|evening)|how are you(?: doing)?|what'?s up|thanks|thank you)[!?.\s]*$/.test(normalized);
}

function isShortTechnicalQuestion(prompt) {
  const normalized = String(prompt || '').trim().toLowerCase();
  if (!normalized || normalized.length > 72) {
    return false;
  }

  if (!/[?]$/.test(normalized) && !/^(?:what|why|how|when|where|can|should|does|do|is|are)\b/.test(normalized)) {
    return false;
  }

  return /(?:function|method|class|hook|api|token|auth|error|test|route|query|state|effect|promise|async|component|config|build|lint|type|schema|diff|git|model|ollama|cache|context|regex|terminal)/.test(normalized);
}

function inferResponseCodeLanguage(messages) {
  const source = Array.isArray(messages)
    ? [...messages]
      .reverse()
      .map((message) => String(message?.content || ''))
      .find((value) => value.includes('```'))
    : '';
  return extractPreferredCodeBlock(source)?.language || '';
}

function buildShellScriptInstruction(request, analysis) {
  if (!analysis?.needsCode) {
    return '';
  }

  const prompt = String(request?.prompt || '').trim();
  if (!isShellScriptPrompt(prompt)) {
    return '';
  }

  return [
    'Return exactly one fenced sh code block and nothing else.',
    'The block must contain only runnable shell script code.',
    'Do not include prose lines unless they are comments starting with #.',
    'Make the script standalone with a shebang and set -euo pipefail when appropriate.',
    'Use mkdir -p for nested directories and create file contents with cat <<\'EOF\' or printf.',
    'Prefer explicit project-root-relative paths instead of repeated cd nesting.',
    'Do not emit markdown fences, explanations, or duplicate shebangs inside the script body.'
  ].join(' ');
}

function isShellScriptPrompt(prompt) {
  const normalized = String(prompt || '').toLowerCase();
  if (!normalized) {
    return false;
  }

  return /\b(?:bash|shell|sh|zsh)\s+script\b/.test(normalized)
    || /\bscript\b.*\b(?:bash|shell|sh|zsh)\b/.test(normalized)
    || /\b[a-z0-9._-]+\.sh\b/.test(normalized);
}

function describeShellIssue(issue) {
  if (!issue || typeof issue !== 'object') {
    return 'the shell script response was malformed';
  }

  if (issue.type === 'markdown-fence') {
    return 'the shell script contained markdown fence markers inside the script body';
  }

  if (issue.type === 'narrative-line') {
    return `the shell script contained narrative prose instead of shell code: "${issue.line}"`;
  }

  if (issue.type === 'missing-parent-dir') {
    return `the shell script writes to ${issue.target} before creating ${issue.parent}`;
  }

  if (issue.type === 'chmod-missing-file') {
    return `the shell script changes permissions for ${issue.target} before creating it`;
  }

  if (issue.type === 'mkdir-file-target') {
    return `the shell script tries to create file-like paths with mkdir: ${(issue.targets || []).join(', ')}`;
  }

  return 'the shell script response was malformed';
}

function getCodeAwareMaxContinuations(value) {
  return Math.max(4, Number(value) || 0);
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

module.exports = {
  ModelEngine
};
