/* ======================================================================
   DYSE · Do You Speak English?
   Módulo central de autenticação e salvamento de progresso (Supabase)
   ----------------------------------------------------------------------
   Este é o ÚNICO arquivo onde você precisa colar a URL e a chave do seu
   projeto Supabase. Todas as páginas (login, área do aluno, atividades,
   painel da professora) usam este mesmo arquivo.
   ====================================================================== */

const SUPABASE_URL = "https://vnpjsjrqghttsagbssxx.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZucGpzanJxZ2h0dHNhZ2Jzc3h4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ4MjMzNzYsImV4cCI6MjEwMDM5OTM3Nn0.g_p_IgFbellbbeSP3MVA8kEKh7GdB3zne6x6fqW4avU";

/* Não altere daqui pra baixo. */

/* ---------- "Lembrar de mim" ----------
   Por padrão o supabase-js guarda a sessão em localStorage (sobrevive
   fechar o navegador). O checkbox "Lembrar de mim" do login troca isso: se
   desmarcado, a sessão vai pra sessionStorage (some ao fechar a aba/
   navegador, mas continua valendo enquanto a pessoa navega pelo site
   normalmente). A preferência em si (dyse-lembrar) sempre fica em
   localStorage — é só uma flag, não é dado sensível, e precisa estar
   disponível antes mesmo de existir sessão pra decidir onde ler/gravar.
   Como cada página estática recria o cliente do zero ao carregar
   assets/dyse-auth.js, a escolha feita no login vale pra navegação inteira
   até o próximo login. */
function dyseSetLembrarDeMim(lembrar){
  localStorage.setItem('dyse-lembrar', lembrar ? '1' : '0');
}
function dyseAuthStorage(){
  const lembrar = localStorage.getItem('dyse-lembrar') !== '0'; // padrão: lembrar
  return lembrar ? window.localStorage : window.sessionStorage;
}

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage: {
      getItem: (key) => dyseAuthStorage().getItem(key),
      setItem: (key, value) => dyseAuthStorage().setItem(key, value),
      removeItem: (key) => dyseAuthStorage().removeItem(key)
    }
  }
});

const TOTAL_ACTIVITIES = 16;

/* ---------- Sessão ---------- */
async function dyseGetSession(){
  const { data } = await sb.auth.getSession();
  return data.session;
}

/* Sessão garantida pra chamar as funções do servidor (/api/*).
   O navegador pode guardar um login que o servidor já encerrou (ex.: saiu
   da conta em outro lugar, trocou de conta várias vezes no mesmo
   navegador) — aí a tela segue funcionando, mas o servidor responde
   "Sessão inválida ou expirada". Aqui conferimos o login no servidor e,
   se precisar, renovamos. Se não der pra renovar, avisa a pessoa e leva
   pro login (devolve null; quem chamou só precisa parar). */
async function dyseSessaoParaServidor(){
  const { data } = await sb.auth.getSession();
  let session = data.session;
  if(session){
    const { error } = await sb.auth.getUser();
    if(!error) return session;
    const r = await sb.auth.refreshSession();
    if(r && r.data && r.data.session){
      const check = await sb.auth.getUser();
      if(!check.error) return r.data.session;
    }
  }
  alert('Sua sessão expirou. Entre de novo para continuar.');
  try{ await sb.auth.signOut({ scope: 'local' }); }catch(e){}
  location.href = '/login.html';
  return null;
}

/* Checagem de cargo tolerante a maiúsculas/espaços extras, caso o valor
   salvo no banco não esteja perfeitamente igual a "teacher". Também vale
   pra quem tem o flag "also_teacher" (ex: um admin que também dá aula —
   ver comentário em supabase-schema.sql, coluna profiles.also_teacher). */
function dyseIsTeacher(profile){
  return !!(profile && (String(profile.role || '').trim().toLowerCase() === 'teacher' || profile.also_teacher === true));
}

/* Mesmo critério, espelhado pro flag "also_student" (ver comentário na
   coluna profiles.also_student, supabase-schema.sql): quem NÃO é "student"
   de role mas também faz atividades como aluno(a) precisa aparecer nas
   listas de aluno (gestão → aba Alunos, chamada, vínculo financeiro, turma
   do professor) igual a qualquer aluno de verdade. */
function dyseIsStudent(profile){
  return !!(profile && (String(profile.role || '').trim().toLowerCase() === 'student' || profile.also_student === true));
}

/* Cache do perfil por carregamento de página: dyseRequireAuth →
   dyseRequireTeacher/dyseRequireAdmin → o init da própria página chamam
   dyseGetProfile em sequência, cada um pedindo a MESMA linha de novo — sem
   isso, cada navegação (e cada clique que salva progresso de atividade,
   via dyseSaveResult/dyseAutosaveParcial/dyseSkipActivity) pagava 2 ou 3
   idas ao banco onde bastava uma. Como cada navegação é um recarregamento
   de página inteiro (não é SPA), essa variável nasce vazia sozinha a cada
   página — não precisa invalidar. */
let DYSE_PROFILE_CACHE = null; // { userId, promise }

async function dyseGetProfile(session){
  if(!session) return null;
  if(DYSE_PROFILE_CACHE && DYSE_PROFILE_CACHE.userId === session.user.id){
    return DYSE_PROFILE_CACHE.promise;
  }

  const promise = (async () => {
    try{
      const { data } = await sb
        .from('profiles')
        .select('*')
        .eq('id', session.user.id)
        .maybeSingle();

      if(data) return data;

      // Autocorreção: se por qualquer motivo o perfil não existe ainda
      // (conta criada antes do gatilho existir, login social, criação manual
      // no painel do Supabase, falha pontual do gatilho, etc.), criamos aqui
      // mesmo, na hora. Assim o login nunca fica "travado" por falta de perfil.
      const fallbackName = session.user.user_metadata?.full_name || session.user.email;
      const { data: created } = await sb
        .from('profiles')
        .upsert(
          { id: session.user.id, full_name: fallbackName, email: session.user.email }, // sem "role" aqui: se a linha já existir, não sobrescreve o role dela
          { onConflict: 'id', ignoreDuplicates: false }
        )
        .select('*')
        .maybeSingle();

      return created;
    }catch(e){
      console.error('dyseGetProfile:', e);
      return null; // nunca deixa isso travar quem chamou — segue como se não tivesse perfil ainda
    }
  })();

  DYSE_PROFILE_CACHE = { userId: session.user.id, promise };
  return promise;
}

/* Bloqueia a página caso não haja login. Chame no topo de páginas
   protegidas (área do aluno, atividades, painel da professora). */
async function dyseRequireAuth(){
  const session = await dyseGetSession();
  if(!session){
    const next = encodeURIComponent(location.pathname + location.search);
    location.href = '/login.html?next=' + next;
    return null;
  }
  const profile = await dyseGetProfile(session); // garante que o perfil existe (autocorreção), em toda página protegida

  // Vídeo de boas-vindas obrigatório: aluno que ainda não assistiu não entra
  // em nenhuma outra página (atividades, calendário...) — volta pra Área do
  // Aluno, que mostra o vídeo e só libera o painel ao final dele.
  if(dyseAlunoPrecisaTutorial(profile) && !location.pathname.startsWith('/area-do-aluno')){
    location.href = '/area-do-aluno.html';
    return null;
  }

  document.documentElement.classList.add('dyse-auth-ready');
  return session;
}

/* ---------- Vídeo de boas-vindas da Área do Aluno ----------
   Só vale pra aluno de verdade (gestão e professoras não passam por isso).
   profiles.tutorial_boas_vindas_em fica NULL até o aluno ver o vídeo inteiro.
   O banco é a fonte da verdade (zerar a coluna faz o vídeo voltar). O
   sessionStorage só cobre o caso raro de a gravação no banco falhar, pra o
   aluno não ficar preso num loop durante a mesma sessão do navegador. */
function dyseAlunoPrecisaTutorial(profile){
  if(!profile) return false;
  if(dyseIsAdmin(profile) || dyseIsTeacher(profile)) return false;
  if(profile.tutorial_boas_vindas_em) return false;
  try{ if(sessionStorage.getItem('dyse_tutorial_visto_' + profile.id)) return false; }catch(e){}
  return true;
}

async function dyseMarcarTutorialVisto(session){
  if(!session) return;
  try{ sessionStorage.setItem('dyse_tutorial_visto_' + session.user.id, '1'); }catch(e){}
  try{ localStorage.removeItem('dyse_tutorial_visto_' + session.user.id); }catch(e){}
  try{
    const { error } = await sb.from('profiles')
      .update({ tutorial_boas_vindas_em: new Date().toISOString() })
      .eq('id', session.user.id);
    if(error) console.error('dyseMarcarTutorialVisto:', error);
  }catch(e){
    console.error('dyseMarcarTutorialVisto:', e);
  }
}

/* Bloqueia a página caso o usuário não seja professor(a). */
async function dyseRequireTeacher(){
  const session = await dyseRequireAuth();
  if(!session) return null;
  const profile = await dyseGetProfile(session);
  if(!dyseIsTeacher(profile)){
    location.href = '/area-do-aluno.html?notice=not-teacher';
    return null;
  }
  return session;
}

/* Checagem de cargo "gestão" (admin), mesmo padrão tolerante do dyseIsTeacher.
   "financeiro" é um papel ACIMA de admin (ver supabase-schema.sql, seção
   1.1): quem é "financeiro" também conta como admin pra tudo que não é o
   módulo financeiro em si (turmas/matérias/alunos/professores). */
function dyseIsAdmin(profile){
  const role = profile ? String(profile.role || '').trim().toLowerCase() : '';
  return role === 'admin' || role === 'financeiro';
}

/* Checagem estrita do papel "financeiro" — ao contrário de dyseIsAdmin(),
   NÃO inclui "admin" comum. Usada só pra decidir se mostra a aba
   Financeiro/colunas financeiras em gestao.html; a trava de verdade é a
   RLS (is_financeiro() no banco), isto aqui é só pra não exibir uma tela
   que vai dar erro de permissão pra quem não pode ver. */
function dyseIsFinanceiro(profile){
  return !!(profile && String(profile.role || '').trim().toLowerCase() === 'financeiro');
}

/* Bloqueia a página caso o usuário não seja da gestão. */
async function dyseRequireAdmin(){
  const session = await dyseRequireAuth();
  if(!session) return null;
  const profile = await dyseGetProfile(session);
  if(!dyseIsAdmin(profile)){
    location.href = dyseIsTeacher(profile) ? '/professora.html?notice=not-admin' : '/area-do-aluno.html?notice=not-admin';
    return null;
  }
  return session;
}

async function dyseLogout(){
  // o próximo login aplica de novo o idioma padrão de quem entrar
  try{ sessionStorage.removeItem('dyse_idioma_aplicado'); }catch(e){}
  await sb.auth.signOut();
  location.href = '/login.html';
}

/* ---------- Reenviar acesso (aluno ou professor) ----------
   Mesmo fluxo de "esqueci minha senha" do Supabase — funciona tanto pra
   quem nunca definiu senha (convite ainda não aceito) quanto pra quem já
   tem conta ativa e perdeu o acesso. Usa a chave anônima (sem precisar de
   service_role nem de função serverless) porque reenviar/recuperar acesso
   por e-mail é uma operação pública por natureza (é o mesmo "esqueci minha
   senha" que qualquer usuário poderia acionar sozinho em /login.html). */
async function dyseReenviarAcesso(email){
  const { error } = await sb.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin + '/definir-senha.html'
  });
  return { error };
}

/* ---------- Barra "Olá, Fulano · Sair" ---------- */
async function dyseRenderAuthBar(containerId){
  const el = document.getElementById(containerId);
  if(!el) return;
  const session = await dyseGetSession();
  if(!session) return;
  const meta = session.user.user_metadata || {};
  const profile = await dyseGetProfile(session);
  const name = (profile && profile.full_name) || meta.full_name || session.user.email;

  // Quem acumula papéis (ex: admin que também dá aula, via also_teacher; ou
  // financeiro/admin/teacher que também é aluno, via also_student) ganha um
  // link pra cada painel que tem direito, em vez de só um link fixo — sem
  // isso não haveria como alcançar /professora.html ou /area-do-aluno.html
  // a partir de /gestao.html (ou vice-versa) pela interface.
  const alsoStudent = !!(profile && profile.also_student);
  const links = [];
  if(dyseIsAdmin(profile)) links.push('<a href="/gestao.html" class="dyse-auth-link">Painel da gestão</a>');
  if(dyseIsTeacher(profile)) links.push('<a href="/professora.html" class="dyse-auth-link">Painel da professora</a>');
  if(!links.length || alsoStudent) links.push('<a href="/area-do-aluno.html" class="dyse-auth-link">Painel do aluno</a>');

  el.innerHTML =
    '<span class="dyse-auth-name">' + escapeHtml(name) + '</span>' +
    links.join('') +
    '<button type="button" class="dyse-auth-logout" onclick="dyseLogout()">Sair</button>';
}

function escapeHtml(s){
  const d = document.createElement('div');
  d.textContent = s || '';
  return d.innerHTML;
}

/* ---------- Salvar resultado de uma atividade ----------
   "aula" é opcional (default 1) — o TOEFL nunca passa esse argumento e
   continua gravando exatamente como antes (todas as linhas dele já ficam
   com aula=1 desde a migration da seção 15 do schema). */
async function dyseSaveResult(course, activityNum, activityTheme, reportText, meta, aula = 1){
  const session = await dyseGetSession();
  if(!session) return { error: 'not-authenticated' };
  const profile = await dyseGetProfile(session);
  const payload = {
    user_id: session.user.id,
    student_name: (profile && profile.full_name) || session.user.user_metadata?.full_name || session.user.email,
    student_email: session.user.email,
    course: course,
    aula: aula,
    activity_num: activityNum,
    activity_theme: activityTheme,
    report_text: reportText,
    meta: meta || {},
    status: 'concluida',
    updated_at: new Date().toISOString()
  };
  const { error } = await sb
    .from('activity_results')
    .upsert(payload, { onConflict: 'user_id,course,aula,activity_num' });
  return { error };
}

/* ---------- Salvar progresso PARCIAL (autosave), sem marcar como concluída ----------
   Faz upsert preservando "status" como 'em_andamento' — usado por atividades
   com autosave contínuo (ex: seções que salvam sozinhas antes do aluno
   clicar em "Concluir"). Nunca sobrescreve um status 'concluida'/'pulada'
   já gravado (ex: reabrir uma atividade já concluída pra revisar não deve
   "voltar" o estado dela pra em_andamento). */
async function dyseAutosaveParcial(course, activityNum, activityTheme, reportText, meta, aula = 1){
  const existing = await dyseLoadResult(course, activityNum, aula);
  if(existing && (existing.status === 'concluida' || existing.status === 'pulada')) return { error: null };
  const session = await dyseGetSession();
  if(!session) return { error: 'not-authenticated' };
  const profile = await dyseGetProfile(session);
  const payload = {
    user_id: session.user.id,
    student_name: (profile && profile.full_name) || session.user.user_metadata?.full_name || session.user.email,
    student_email: session.user.email,
    course: course,
    aula: aula,
    activity_num: activityNum,
    activity_theme: activityTheme,
    report_text: reportText,
    meta: meta || {},
    status: 'em_andamento',
    updated_at: new Date().toISOString()
  };
  const { error } = await sb
    .from('activity_results')
    .upsert(payload, { onConflict: 'user_id,course,aula,activity_num' });
  return { error };
}

/* ---------- Pular atividade ----------
   Grava status='pulada' SEM apagar report_text/meta já existentes — por
   isso é um UPDATE parcial quando já existe linha (nunca um upsert do
   payload inteiro), e só insere uma linha mínima quando não existia nada
   ainda. Passa pela trigger "enforce_activity_published" do banco (seção
   15.4 do schema): pular uma atividade bloqueada é rejeitado igual a
   concluir uma. */
async function dyseSkipActivity(course, activityNum, aula = 1){
  const session = await dyseGetSession();
  if(!session) return { error: 'not-authenticated' };
  const { data: existing } = await sb
    .from('activity_results')
    .select('id')
    .eq('user_id', session.user.id).eq('course', course).eq('aula', aula).eq('activity_num', activityNum)
    .maybeSingle();
  if(existing){
    const { error } = await sb
      .from('activity_results')
      .update({ status: 'pulada', skipped_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', existing.id);
    return { error };
  }
  const profile = await dyseGetProfile(session);
  const { error } = await sb.from('activity_results').insert({
    user_id: session.user.id,
    student_name: (profile && profile.full_name) || session.user.user_metadata?.full_name || session.user.email,
    student_email: session.user.email,
    course: course,
    aula: aula,
    activity_num: activityNum,
    status: 'pulada',
    skipped_at: new Date().toISOString(),
    meta: {}
  });
  return { error };
}

/* ---------- Buscar resultado salvo de UMA atividade (para retomar) ---------- */
async function dyseLoadResult(course, activityNum, aula = 1){
  const session = await dyseGetSession();
  if(!session) return null;
  const { data, error } = await sb
    .from('activity_results')
    .select('*')
    .eq('user_id', session.user.id)
    .eq('course', course)
    .eq('aula', aula)
    .eq('activity_num', activityNum)
    .maybeSingle();
  if(error) return null;
  return data;
}

/* ---------- Listar TODOS os resultados do aluno logado (área do aluno) ----------
   Se "course" for informado, filtra só aquele curso; se "aula" também for
   informado, filtra também por aula (senão traz todas as aulas do curso). */
async function dyseListMyResults(course, aula){
  const session = await dyseGetSession();
  if(!session) return [];
  let query = sb
    .from('activity_results')
    .select('course, aula, activity_num, activity_theme, status, updated_at, meta')
    .eq('user_id', session.user.id);
  if(course) query = query.eq('course', course);
  if(aula !== undefined && aula !== null) query = query.eq('aula', aula);
  const { data, error } = await query;
  return error ? [] : data;
}

/* ---------- [Professora] listar TODOS os resultados de TODOS os alunos ---------- */
async function dyseListAllResults(){
  const { data, error } = await sb
    .from('activity_results')
    .select('*')
    .order('student_name', { ascending: true })
    .order('course', { ascending: true })
    .order('activity_num', { ascending: true });
  return error ? [] : data;
}

/* ---------- Atividades liberadas (visíveis) por curso+aula ----------
   Retorna um Set com os números das atividades marcadas como liberadas.
   "aula" default 1 — o TOEFL (sem conceito de aula) nunca passa esse
   argumento e continua funcionando exatamente como antes. */
async function dyseGetPublishedSet(course, aula = 1){
  const { data, error } = await sb
    .from('published_activities')
    .select('activity_num, is_published')
    .eq('course', course)
    .eq('aula', aula);
  if(error || !data) return new Set();
  return new Set(data.filter(r => r.is_published).map(r => r.activity_num));
}

/* Mesma coisa, mas de TODAS as aulas de um curso numa única consulta —
   usado onde precisa somar o publicado aula por aula (ex: card de
   progresso do A1 na área do aluno, que tem 44 aulas): sem isso, quem
   chama faz 1 consulta por aula em sequência, 44 idas ao banco só pra
   abrir a página. Aula sem nenhuma atividade publicada nem aparece aqui. */
async function dyseGetPublishedSetsPorAula(course){
  const { data, error } = await sb
    .from('published_activities')
    .select('aula, activity_num, is_published')
    .eq('course', course);
  const porAula = {};
  if(!error && data) data.forEach(r => {
    if(!r.is_published) return;
    (porAula[r.aula] = porAula[r.aula] || new Set()).add(r.activity_num);
  });
  return porAula;
}

/* ---------- [Professora] listar liberação de TODAS as atividades de uma aula de um curso ----------
   Retorna um Map activity_num -> true/false (mesmo as nunca tocadas voltam como false). */
async function dyseGetPublishedMap(course, aula = 1){
  const { data, error } = await sb
    .from('published_activities')
    .select('activity_num, is_published')
    .eq('course', course)
    .eq('aula', aula);
  const map = {};
  if(!error && data) data.forEach(r => map[r.activity_num] = r.is_published);
  return map;
}

/* ---------- [Professora] liberar ou ocultar uma atividade ---------- */
async function dyseSetPublished(course, activityNum, isPublished, aula = 1){
  const { error } = await sb
    .from('published_activities')
    .upsert(
      { course, aula, activity_num: activityNum, is_published: isPublished, updated_at: new Date().toISOString() },
      { onConflict: 'course,aula,activity_num' }
    );
  return { error };
}

/* ---------- Bloqueia a página de atividade se ela não estiver liberada.
   Professoras sempre podem acessar (útil pra revisar/testar antes de liberar). */
async function dyseRequirePublished(course, activityNum, aula = 1){
  const session = await dyseGetSession();
  if(!session) return false;
  const profile = await dyseGetProfile(session);
  if(dyseIsTeacher(profile) || dyseIsAdmin(profile)) return true;

  const published = await dyseGetPublishedSet(course, aula);
  if(!published.has(activityNum)){
    location.href = '/area-do-aluno.html?notice=locked';
    return false;
  }
  return true;
}

/* ======================================================================
   ATIVIDADES (estilo Flexge, cursos "ativ-<nivel>") — liberação POR ALUNO
   Tabela aluno_atividades_liberadas (seção 35 do schema). O aluno vê todas
   as atividades do nível da turma dele, mas só faz as liberadas pra ele.
   ====================================================================== */

/* Aluno logado: Set "course:aula:num" das atividades liberadas pra ele. */
async function dyseMinhasPraticasLiberadas(){
  const session = await dyseGetSession();
  if(!session) return new Set();
  const { data, error } = await sb
    .from('aluno_atividades_liberadas')
    .select('course, aula, activity_num, liberada')
    .eq('aluno_id', session.user.id);
  if(error || !data) return new Set();
  return new Set(data.filter(r => r.liberada).map(r => r.course + ':' + r.aula + ':' + r.activity_num));
}

/* [Professora] liberações de UM aluno: Set "course:aula:num". */
async function dysePraticasLiberadasDoAluno(alunoId){
  const { data, error } = await sb
    .from('aluno_atividades_liberadas')
    .select('course, aula, activity_num, liberada')
    .eq('aluno_id', alunoId);
  if(error || !data) return new Set();
  return new Set(data.filter(r => r.liberada).map(r => r.course + ':' + r.aula + ':' + r.activity_num));
}

/* [Professora] libera/bloqueia uma atividade pra um aluno. */
async function dyseSetPraticaAluno(alunoId, course, aula, activityNum, liberada){
  const session = await dyseGetSession();
  const { error } = await sb
    .from('aluno_atividades_liberadas')
    .upsert({
      aluno_id: alunoId, course: course, aula: aula, activity_num: activityNum,
      liberada: !!liberada, liberada_por: session ? session.user.id : null,
      updated_at: new Date().toISOString()
    }, { onConflict: 'aluno_id,course,aula,activity_num' });
  return { error };
}

/* [Professora] liberações de VÁRIOS alunos (ex.: a turma inteira), numa consulta:
   { "course:aula:num": Set(aluno_id) } só com as liberadas. */
async function dysePraticasLiberadasDosAlunos(alunoIds){
  if(!alunoIds || !alunoIds.length) return {};
  const { data, error } = await sb
    .from('aluno_atividades_liberadas')
    .select('aluno_id, course, aula, activity_num, liberada')
    .in('aluno_id', alunoIds);
  const mapa = {};
  if(!error && data) data.filter(r => r.liberada).forEach(r => {
    const k = r.course + ':' + r.aula + ':' + r.activity_num;
    (mapa[k] = mapa[k] || new Set()).add(r.aluno_id);
  });
  return mapa;
}

/* [Professora] libera/bloqueia várias atividades para vários alunos de uma vez
   (liberar para a turma). itens = [{ course, aula, num }]. Uma gravação só;
   não mexe no "refazer" já liberado. */
async function dyseSetPraticasVarios(alunoIds, itens, liberada){
  if(!alunoIds || !alunoIds.length || !itens || !itens.length) return { error: null };
  const session = await dyseGetSession();
  const agora = new Date().toISOString();
  const linhas = [];
  alunoIds.forEach(id => itens.forEach(it => linhas.push({
    aluno_id: id, course: it.course, aula: it.aula, activity_num: it.num,
    liberada: !!liberada, liberada_por: session ? session.user.id : null, updated_at: agora
  })));
  const { error } = await sb.from('aluno_atividades_liberadas').upsert(linhas, { onConflict: 'aluno_id,course,aula,activity_num' });
  return { error };
}

/* [Professora] resultados de UM aluno nos cursos de atividade. */
async function dyseResultadosPraticasDoAluno(alunoId){
  const { data, error } = await sb
    .from('activity_results')
    .select('course, aula, activity_num, status, meta, updated_at')
    .eq('user_id', alunoId)
    .like('course', 'ativ-%');
  return error ? [] : (data || []);
}

/* ---------- Status das atividades (seção 48: atividades_status) ----------
   Quando o slide de uma aula muda, entram atividades novas e as antigas NÃO
   são apagadas: ficam desativadas (motivo "substituida" ou "desativada").
   Sem linha na tabela = ativa. */
let DYSE_STATUS_ATIV = null;
async function dyseStatusAtividades(forcar){
  if(DYSE_STATUS_ATIV && !forcar) return DYSE_STATUS_ATIV;
  const mapa = {};
  try{
    const { data, error } = await sb.from('atividades_status').select('*');
    if(!error && data) data.forEach(r => { mapa[r.course + ':' + r.aula + ':' + r.activity_num] = r; });
  }catch(e){}
  DYSE_STATUS_ATIV = mapa;
  return mapa;
}
function dyseStatusAtividade(course, aula, num){
  return (DYSE_STATUS_ATIV && DYSE_STATUS_ATIV[course + ':' + aula + ':' + num]) || null;
}
function dyseAtividadeInativa(course, aula, num){
  const r = dyseStatusAtividade(course, aula, num);
  return !!(r && r.ativa === false);
}
/* Tira do catálogo (window.DYSE_PRATICAS) as atividades desativadas.
   manter(chave) → true mantém a atividade mesmo desativada (ex.: o aluno já fez),
   marcada com at.inativa = true. */
async function dyseAplicarStatusPraticas(manter){
  if(!window.DYSE_PRATICAS) return;
  await dyseStatusAtividades();
  Object.keys(DYSE_PRATICAS).forEach(slug => {
    const nivel = DYSE_PRATICAS[slug];
    nivel.aulas.forEach(aula => {
      aula.atividades = aula.atividades.filter(at => {
        const chave = nivel.course + ':' + aula.aula + ':' + at.num;
        const r = DYSE_STATUS_ATIV[chave];
        if(!(r && r.ativa === false)) return true;
        at.inativa = true; at.statusInfo = r;
        return !!(manter && manter(chave));
      });
    });
  });
}
/* [Gestão] grava o status de uma atividade. status = 'ativa' | 'desativada' | 'substituida'. */
async function dyseSetStatusAtividade(course, aula, num, status, substituidaPor){
  const session = await dyseGetSession();
  let res;
  if(status === 'ativa'){
    res = await sb.from('atividades_status').delete().eq('course', course).eq('aula', aula).eq('activity_num', num);
  } else {
    const atual = dyseStatusAtividade(course, aula, num);
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    res = await sb.from('atividades_status').upsert({
      course: course, aula: aula, activity_num: num, ativa: false, motivo: status,
      substituida_em: status === 'substituida' ? ((atual && atual.substituida_em) || hoje) : null,
      substituida_por: status === 'substituida' ? (substituidaPor || (atual && atual.substituida_por) || null) : null,
      atualizado_por: session ? session.user.id : null, atualizado_em: new Date().toISOString()
    }, { onConflict: 'course,aula,activity_num' });
  }
  if(!res.error) await dyseStatusAtividades(true);
  return { error: res.error };
}

/* Página de atividade: professora/gestão sempre entram (pra revisar);
   aluno só se a atividade estiver liberada PRA ELE. */
async function dyseRequirePraticaLiberada(course, aula, activityNum){
  const session = await dyseGetSession();
  if(!session) return false;
  const profile = await dyseGetProfile(session);
  if(dyseIsTeacher(profile) || dyseIsAdmin(profile)) return true;
  const set = await dyseMinhasPraticasLiberadas();
  if(!set.has(course + ':' + aula + ':' + activityNum)){
    location.href = '/area-do-aluno.html?notice=locked#praticas';
    return false;
  }
  // Atividade desativada/substituída: só entra quem já tem resultado dela (refazer).
  await dyseStatusAtividades();
  if(dyseAtividadeInativa(course, aula, activityNum)){
    const { data } = await sb.from('activity_results').select('activity_num').eq('user_id', session.user.id)
      .eq('course', course).eq('aula', aula).eq('activity_num', activityNum).limit(1);
    if(!data || !data.length){
      location.href = '/area-do-aluno.html?notice=locked#praticas';
      return false;
    }
  }
  return true;
}

/* ---------- Refazer atividade (só com liberação da professora) ----------
   aluno_atividades_liberadas.refazer_liberado_em (seção 38): o aluno pode
   refazer uma atividade concluída se essa data for MAIS RECENTE que o
   resultado salvo (activity_results.updated_at). Ao refazer e salvar, o
   resultado fica mais novo e o refazer "se consome" sozinho. O banco barra
   a regravação sem liberação (trigger enforce_activity_published). */

/* Aluno logado: { "course:aula:num": refazer_liberado_em }. */
async function dyseMinhasPraticasRefazer(){
  const session = await dyseGetSession();
  if(!session) return {};
  const { data, error } = await sb.from('aluno_atividades_liberadas').select('*').eq('aluno_id', session.user.id);
  const map = {};
  if(!error && data) data.forEach(r => { if(r.refazer_liberado_em) map[r.course + ':' + r.aula + ':' + r.activity_num] = r.refazer_liberado_em; });
  return map;
}

/* [Professora] mesma coisa, de UM aluno. */
async function dysePraticasRefazerDoAluno(alunoId){
  const { data, error } = await sb.from('aluno_atividades_liberadas').select('*').eq('aluno_id', alunoId);
  const map = {};
  if(!error && data) data.forEach(r => { if(r.refazer_liberado_em) map[r.course + ':' + r.aula + ':' + r.activity_num] = r.refazer_liberado_em; });
  return map;
}

/* [Professora] libera o aluno a refazer UMA atividade (uma vez). */
async function dyseLiberarRefazerPratica(alunoId, course, aula, activityNum){
  const session = await dyseGetSession();
  const { error } = await sb.from('aluno_atividades_liberadas').upsert({
    aluno_id: alunoId, course: course, aula: aula, activity_num: activityNum,
    liberada: true, refazer_liberado_em: new Date().toISOString(),
    liberada_por: session ? session.user.id : null, updated_at: new Date().toISOString()
  }, { onConflict: 'aluno_id,course,aula,activity_num' });
  return { error };
}

/* ---------- Ranking mensal (média 0–100) ----------
   RPC ranking_mensal(p_mes) (seção 40): 50 pts atividades + 30 pts presença
   + 20 pts Speaking Club. Gestão vê todos com nome e detalhes; professora e
   aluno veem o top 5 (sem nome) e a própria linha com os detalhes. */
async function dyseRankingMensal(mes){
  const { data, error } = await sb.rpc('ranking_mensal', { p_mes: mes || null });
  return { data: data || [], error };
}
async function dyseRankingMensalAvisos(mes){
  const { data, error } = await sb.rpc('ranking_mensal_avisos', { p_mes: mes || null });
  return error ? [] : (data || []);
}
/* Meta semanal de atividades (igual para todos os níveis): o aluno faz no máximo
   DYSE_META_SEMANAL atividades por semana, mesmo que a professora tenha liberado
   mais. A semana vai de segunda 00:00 a domingo 23:59 (horário de Brasília). No
   ranking do mês, cada atividade vale 50 / (meta semanal x semanas letivas). */
const DYSE_META_SEMANAL = 5;
function dyseSemanaAtualSP(){
  const sp = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const dow = (sp.getDay() + 6) % 7;   // 0 = segunda
  const seg = new Date(sp.getFullYear(), sp.getMonth(), sp.getDate() - dow);
  const p2 = n => String(n).padStart(2, '0');
  const ymd = seg.getFullYear() + '-' + p2(seg.getMonth() + 1) + '-' + p2(seg.getDate());
  return { inicio: ymd + 'T00:00:00-03:00', diasParaVoltar: 7 - dow };
}
async function dyseMetaSemanal(){
  // Sem limite semanal (usuário, 25/11/2026): o aluno faz todas as atividades que a
  // professora liberar. Retornar null desliga a trava e o aviso de meta na Área do
  // Aluno e no fim da atividade. A nova regra será definida em fevereiro/2027.
  return null;
  const session = await dyseGetSession();
  if(!session) return null;
  const sem = dyseSemanaAtualSP();
  const { count, error } = await sb.from('activity_results').select('user_id', { count: 'exact', head: true })
    .eq('user_id', session.user.id).like('course', 'ativ-%').eq('status', 'concluida').gte('created_at', sem.inicio);
  if(error){ console.error('dyseMetaSemanal', error); return null; }
  const feitas = count || 0;
  return { feitas, meta: DYSE_META_SEMANAL, atingida: feitas >= DYSE_META_SEMANAL, diasParaVoltar: sem.diasParaVoltar };
}
function dyseVolteEmTexto(dias){
  return dias <= 1 ? 'amanhã (segunda-feira)' : 'em ' + dias + ' dias (na segunda-feira)';
}

// Compatibilidade: o antigo ranking por pontos.
async function dyseRankingAtividades(){
  const { data, error } = await sb.rpc('ranking_atividades');
  return { data: data || [], error };
}
const DYSE_MESES = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
function dyseMesAtualISO(){
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-01';
}
function dyseNomeMes(iso){ const [a, m] = String(iso).split('-'); return DYSE_MESES[Number(m) - 1] + ' de ' + a; }

/* ---------- Ranking Black (seção 43) ----------
   Turma com material Black (matéria "*-black") tem ranking só dela: conta só a
   soma dos pontos das atividades concluídas no mês. O aluno Black vê só esse
   ranking; gestão e professora veem o geral e, embaixo, o Black. */
async function dyseEuBlack(){
  const { data, error } = await sb.rpc('eu_black');
  if(error){ console.error('eu_black:', error); return false; }
  return data === true;
}
async function dyseRankingBlack(mes){
  const { data, error } = await sb.rpc('ranking_black', { p_mes: mes || null });
  return { data: data || [], error };
}
function dyseRankingBlackHtml(data, mes, soAluno){
  const esc = s => { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; };
  const pts = v => Number(v || 0).toLocaleString('pt-BR');
  const elegiveis = data.filter(r => r.elegivel);
  const verTodos = data.some(r => r.nome);
  const eu = data.find(r => r.eu);
  const lista = verTodos ? elegiveis : elegiveis.filter(r => r.posicao <= 3);
  const medalha = p => p <= 3
    ? '<span class="msr" aria-hidden="true" style="font-size:30px; font-variation-settings:\'FILL\' 1,\'wght\' 500,\'GRAD\' 0,\'opsz\' 40; color:' + (p === 1 ? '#E0A100' : p === 2 ? '#9AA3AD' : '#B8733D') + ';">workspace_premium</span>'
    : p + 'º';
  const partes = r => r.atividades_feitas == null ? '' :
    '<div class="dy-rank-parts"><span><b>' + r.atividades_feitas + '</b> atividade' + (r.atividades_feitas === 1 ? '' : 's') + ' no mês</span>' +
    (r.qualidade != null ? '<span title="Desempate: % de acertos de primeira">' + Number(r.qualidade).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '% de primeira</span>' : '') + '</div>';
  const linhas = lista.length ? lista.map(r =>
    '<div class="dy-rank-row' + (r.posicao <= 3 ? ' podio p' + r.posicao : '') + (r.eu ? ' eu' : '') + '">' +
      '<span class="pos">' + medalha(r.posicao) + '</span>' +
      '<span class="who">' + (r.nome ? esc(r.nome) : (r.eu ? 'Você' : 'Aluno(a) ' + r.posicao + 'º lugar')) + partes(r) + '</span>' +
      '<span class="pts">' + pts(r.pontos) + ' <small>pts</small></span>' +
    '</div>').join('')
    : '<p style="opacity:.7; padding:10px 4px;">Ainda não há alunos pontuando neste mês.</p>';
  const naoElegiveis = verTodos ? data.filter(r => !r.elegivel) : [];
  let minha = '';
  if(eu && !eu.elegivel){
    const prox = new Date(mes + 'T12:00:00'); prox.setMonth(prox.getMonth() + 1);
    minha = '<div class="dy-rank-me">Você entrou neste mês: sua pontuação começa a contar em <b>' + DYSE_MESES[prox.getMonth()] + '</b>.</div>';
  } else if(eu && eu.posicao > 3){
    minha = '<div class="dy-rank-me">Sua posição: <b>' + eu.posicao + 'º lugar</b> com <b>' + pts(eu.pontos) + ' pts</b>' + partes(eu) + '</div>';
  } else if(eu){
    minha = '<div class="dy-rank-me top">Você está no top 3! <b>' + eu.posicao + 'º lugar</b> com <b>' + pts(eu.pontos) + ' pts</b>' + partes(eu) + '</div>';
  }
  return (soAluno ? '' : '<h3 class="dy-rank-sec">Ranking Black <small>turmas com material Black</small></h3>') +
    '<div class="dy-rank-card">' + linhas + '</div>' +
    (naoElegiveis.length ? '<p class="dy-rank-fora"><b>Começam a pontuar no mês seguinte</b> (entraram depois do dia 1º): ' + naoElegiveis.map(r => esc(r.nome || 'Aluno(a)')).join(', ') + '.</p>' : '') +
    minha +
    '<p class="dy-rank-how"><b>Como funciona' + (soAluno ? '' : ' o Ranking Black') + ':</b> soma dos pontos das atividades que você conclui no mês. ' +
    'Cada atividade conta só os pontos da primeira vez que você termina. ' +
    'Empate: vence quem tem mais acertos de primeira, depois menos erros, depois menos tempo nas atividades e, por último, quem está há mais tempo na DYSE.</p>';
}

/* Monta o ranking dentro de "container" — mesma tela no painel do aluno,
   da professora e da gestão. */
async function dyseRenderRankingAtividades(container, mesEscolhido){
  if(!container) return;
  const mes = mesEscolhido || container.dataset.mes || dyseMesAtualISO();
  container.dataset.mes = mes;
  container.innerHTML = '<p style="opacity:.6;">Carregando ranking...</p>';
  const session = await dyseGetSession();
  const perfil = session ? await dyseGetProfile(session) : null;
  const papel = perfil ? String(perfil.role || '').trim().toLowerCase() : '';
  const equipe = papel === 'admin' || papel === 'financeiro' || papel === 'teacher';
  const souBlack = !equipe && await dyseEuBlack();
  const [{ data, error }, avisos, black] = await Promise.all([
    souBlack ? Promise.resolve({ data: [], error: null }) : dyseRankingMensal(mes),
    souBlack ? Promise.resolve([]) : dyseRankingMensalAvisos(mes),
    (souBlack || equipe) ? dyseRankingBlack(mes) : Promise.resolve({ data: [], error: null })
  ]);
  if(black.error) console.error('ranking_black:', black.error);
  const esc = s => { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; };
  if(error || (souBlack && black.error)){
    console.error('ranking_mensal:', error);
    container.innerHTML = '<p style="opacity:.75;">Não foi possível carregar o ranking agora. Tente de novo em instantes.</p>';
    return;
  }
  const num = v => v == null ? '–' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const elegiveis = data.filter(r => r.elegivel);
  const verTodos = data.some(r => r.nome);          // gestão: recebe nomes e detalhes de todos
  const eu = data.find(r => r.eu);
  const lista = verTodos ? elegiveis : elegiveis.filter(r => r.posicao <= 3);
  const medalha = p => p <= 3
    ? '<span class="msr" aria-hidden="true" style="font-size:30px; font-variation-settings:\'FILL\' 1,\'wght\' 500,\'GRAD\' 0,\'opsz\' 40; color:' + (p === 1 ? '#E0A100' : p === 2 ? '#9AA3AD' : '#B8733D') + ';">workspace_premium</span>'
    : p + 'º';
  const partes = r => r.pts_atividades == null ? '' :
    '<div class="dy-rank-parts">' +
      '<span title="Atividades feitas ÷ liberadas no mês"><b>' + num(r.pts_atividades) + '</b>/50 atividades <small>(' + r.atividades_feitas + ' de ' + r.atividades_liberadas + ')</small></span>' +
      '<span title="Presenças ÷ aulas do mês (faltas justificadas, gravada e remarcou não contam)"><b>' + num(r.pts_presenca) + '</b>/30 presença <small>(' + r.aulas_presente + ' de ' + r.aulas_contadas + ')</small></span>' +
      '<span title="Semanas em que foi ao Speaking ÷ semanas com Speaking no mês"><b>' + num(r.pts_speaking) + '</b>/20 speaking <small>(' + r.speaking_semanas + ' de ' + r.speaking_previstas + ')</small></span>' +
      (r.qualidade != null ? '<span title="Desempate: % de acertos de primeira nas atividades do mês">' + num(r.qualidade) + '% de primeira</span>' : '') +
    '</div>';
  const linhas = lista.length ? lista.map(r =>
    '<div class="dy-rank-row' + (r.posicao <= 3 ? ' podio p' + r.posicao : '') + (r.eu ? ' eu' : '') + '">' +
      '<span class="pos">' + medalha(r.posicao) + '</span>' +
      '<span class="who">' + (r.nome ? esc(r.nome) : (r.eu ? 'Você' : 'Aluno(a) ' + r.posicao + 'º lugar')) + partes(r) + '</span>' +
      '<span class="pts">' + num(r.media) + ' <small>/100</small></span>' +
    '</div>').join('')
    : '<p style="opacity:.7; padding:10px 4px;">Ainda não há alunos pontuando neste mês.</p>';
  const naoElegiveis = verTodos ? data.filter(r => !r.elegivel) : [];
  let minha = '';
  if(eu && !eu.elegivel){
    const prox = new Date(mes + 'T12:00:00'); prox.setMonth(prox.getMonth() + 1);
    minha = '<div class="dy-rank-me">Você entrou neste mês: sua pontuação começa a contar em <b>' + DYSE_MESES[prox.getMonth()] + '</b>.</div>';
  } else if(eu && eu.posicao > 3){
    minha = '<div class="dy-rank-me">Sua posição: <b>' + eu.posicao + 'º lugar</b> com média <b>' + num(eu.media) + '</b>' + partes(eu) + '</div>';
  } else if(eu){
    minha = '<div class="dy-rank-me top">Você está no top 3! <b>' + eu.posicao + 'º lugar</b> com média <b>' + num(eu.media) + '</b>' + partes(eu) + '</div>';
  }
  const avisoHtml = avisos.length && (verTodos || !eu)
    ? '<div class="dy-rank-aviso"><b>Atenção:</b> semana(s) letiva(s) sem Speaking registrado: ' +
      avisos.map(a => { const d = new Date(a.semana + 'T12:00:00'); return 'semana de ' + d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }); }).join(', ') +
      '. Se houve Speaking, registre no menu Speaking — enquanto isso essas semanas não contam para ninguém.</div>'
    : '';
  // Seletor de mês: o mês atual e os 11 anteriores.
  const opcoes = [];
  const base = new Date(dyseMesAtualISO() + 'T12:00:00');
  for(let k = 0; k < 12; k++){
    const d = new Date(base); d.setMonth(base.getMonth() - k);
    const iso = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-01';
    opcoes.push('<option value="' + iso + '"' + (iso === mes ? ' selected' : '') + '>' + dyseNomeMes(iso) + (k === 0 ? ' (atual)' : '') + '</option>');
  }
  container.innerHTML =
    '<style>' +
      '.dy-rank{max-width:720px;}' +
      '.dy-rank-top{display:flex; align-items:center; gap:10px; margin-bottom:14px; flex-wrap:wrap;}' +
      '.dy-rank-top select{border:2px solid #eee0cf; border-radius:12px; padding:8px 12px; font-family:inherit; font-size:.9rem; background:#fff; color:#3A1D10;}' +
      '.dy-rank-card{background:#fff; border-radius:22px; box-shadow:0 12px 32px rgba(58,29,16,.10); padding:10px 14px; margin-bottom:14px;}' +
      '.dy-rank-row{display:flex; align-items:center; gap:14px; padding:12px 8px; border-bottom:1px dashed #F1DCC6;}' +
      '.dy-rank-row:last-child{border-bottom:none;}' +
      '.dy-rank-row .pos{width:42px; height:42px; border-radius:14px; background:#FFF3E6; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:1rem; color:#562915; flex:none;}' +
      '.dy-rank-row.podio .pos{font-size:1.5rem; background:transparent;}' +
      '.dy-rank-row.p1{background:linear-gradient(90deg,#FDF0DD,transparent); border-radius:14px;}' +
      '.dy-rank-row .who{flex:1; font-weight:600; color:#3A1D10; line-height:1.25; min-width:0;}' +
      '.dy-rank-parts{display:flex; flex-wrap:wrap; gap:4px 12px; margin-top:4px; font-weight:500; font-size:.74rem; color:#562915;}' +
      '.dy-rank-parts b{color:#3A1D10;} .dy-rank-parts small{opacity:.65;}' +
      '.dy-rank-row .pts{font-weight:800; font-size:1.25rem; color:#CE8613; white-space:nowrap;} .dy-rank-row .pts small{font-size:.7rem; font-weight:600;}' +
      '.dy-rank-row.eu{box-shadow:inset 0 0 0 2px #D03B55; border-radius:14px;}' +
      '.dy-rank-me{background:#3A1D10; color:#FFF3E6; border-radius:18px; padding:12px 18px; font-size:.88rem;} .dy-rank-me b{color:#F0A224;}' +
      '.dy-rank-me .dy-rank-parts{color:#FFF3E6;} .dy-rank-me .dy-rank-parts b{color:#F0A224;}' +
      '.dy-rank-me.top{background:#E3F4EA; color:#2E8B57;} .dy-rank-me.top b{color:#1F6B41;} .dy-rank-me.top .dy-rank-parts{color:#2E8B57;} .dy-rank-me.top .dy-rank-parts b{color:#1F6B41;}' +
      '.dy-rank-aviso{background:#FDF0DD; color:#7A4A12; border-radius:14px; padding:10px 14px; font-size:.82rem; margin-bottom:14px;}' +
      '.dy-rank-fora{font-size:.8rem; color:#562915; opacity:.8; margin:0 0 14px;}' +
      '.dy-rank-how{font-size:.8rem; color:#562915; opacity:.8; margin-top:14px; line-height:1.6;}' +
      '.dy-rank-sec{font-size:1.05rem; font-weight:600; color:#3A1D10; margin:30px 0 10px;} .dy-rank-sec small{font-size:.75rem; font-weight:500; opacity:.7; margin-left:6px;}' +
    '</style>' +
    '<div class="dy-rank">' +
      '<div class="dy-rank-top"><label for="dyRankMes" style="font-weight:700; font-size:.85rem; color:#562915;">Mês</label>' +
        '<select id="dyRankMes">' + opcoes.join('') + '</select></div>' +
      (souBlack ? dyseRankingBlackHtml(black.data, mes, true) + '</div>' : '') +
      (souBlack ? '' :
      avisoHtml +
      '<div class="dy-rank-card">' + linhas + '</div>' +
      (naoElegiveis.length ? '<p class="dy-rank-fora"><b>Começam a pontuar no mês seguinte</b> (entraram depois do dia 1º): ' + naoElegiveis.map(r => esc(r.nome || 'Aluno(a)')).join(', ') + '.</p>' : '') +
      minha +
      '<p class="dy-rank-how"><b>Como funciona:</b> média de 0 a 100 no mês — <b>50</b> pelas atividades (feitas ÷ liberadas no mês), ' +
      '<b>30</b> pela presença nas aulas (falta justificada, "vai assistir gravada" e "remarcou" não contam como falta) e ' +
      '<b>20</b> pelo Speaking Club (ir pelo menos 1 vez por semana). Feriados e recessos do calendário não contam. ' +
      'Empate: vence quem tem mais acertos de primeira, depois menos erros, depois menos tempo nas atividades e, por último, quem está há mais tempo na DYSE.</p>' +
      (equipe && !black.error && black.data.length ? dyseRankingBlackHtml(black.data, mes, false) : '') +
    '</div>');
  const sel = container.querySelector('#dyRankMes');
  if(sel) sel.onchange = () => dyseRenderRankingAtividades(container, sel.value);
}

/* ---------- Speaking Club (seção 40.4) ----------
   Um encontro por data; a equipe marca quem foi. Tela compartilhada entre
   o painel da professora e o da gestão. */
async function dyseSpeakingAlunos(){
  const { data, error } = await sb.rpc('speaking_alunos');
  return { data: data || [], error };
}
async function dyseSpeakingEncontrosDoMes(mesISO){
  const d0 = new Date(mesISO + 'T12:00:00');
  const fim = new Date(d0); fim.setMonth(d0.getMonth() + 1); fim.setDate(0);
  const ate = fim.getFullYear() + '-' + String(fim.getMonth() + 1).padStart(2, '0') + '-' + String(fim.getDate()).padStart(2, '0');
  const { data: encontros } = await sb.from('speaking_encontros').select('id, data').gte('data', mesISO).lte('data', ate).order('data');
  const ids = (encontros || []).map(e => e.id);
  const { data: pres } = ids.length ? await sb.from('speaking_presencas').select('encontro_id, aluno_id, presente').in('encontro_id', ids) : { data: [] };
  return { encontros: encontros || [], presencas: pres || [] };
}
async function dyseSalvarSpeaking(dataISO, presencas){
  const { data: enc, error } = await sb.from('speaking_encontros').upsert({ data: dataISO }, { onConflict: 'data' }).select('id').maybeSingle();
  if(error || !enc) return { error: error || { message: 'Não foi possível criar o encontro.' } };
  const linhas = presencas.map(p => ({ encontro_id: enc.id, aluno_id: p.aluno_id, presente: !!p.presente, atualizado_em: new Date().toISOString() }));
  const { error: e2 } = linhas.length ? await sb.from('speaking_presencas').upsert(linhas, { onConflict: 'encontro_id,aluno_id' }) : { error: null };
  return { error: e2 };
}
async function dyseExcluirSpeaking(dataISO){
  const { error } = await sb.from('speaking_encontros').delete().eq('data', dataISO);
  return { error };
}

async function dyseRenderSpeaking(container){
  if(!container) return;
  const esc = s => { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; };
  const hoje = (() => { const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })();
  const dataSel = container.dataset.data || hoje;
  container.dataset.data = dataSel;
  container.innerHTML = '<p style="opacity:.6;">Carregando...</p>';
  const mes = dataSel.slice(0, 7) + '-01';
  const [{ data: alunos, error }, { encontros, presencas }] = await Promise.all([dyseSpeakingAlunos(), dyseSpeakingEncontrosDoMes(mes)]);
  if(error){ container.innerHTML = '<p style="opacity:.75;">Não foi possível carregar os alunos: ' + esc(error.message) + '</p>'; return; }
  const encDoDia = encontros.find(e => e.data === dataSel);
  const presDoDia = {};
  presencas.filter(p => encDoDia && p.encontro_id === encDoDia.id).forEach(p => { presDoDia[p.aluno_id] = p.presente; });
  // Resumo do mês: quantos encontros cada aluno foi.
  const foiPorAluno = {};
  presencas.filter(p => p.presente).forEach(p => { foiPorAluno[p.aluno_id] = (foiPorAluno[p.aluno_id] || 0) + 1; });
  const fmt = iso => new Date(iso + 'T12:00:00').toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  container.innerHTML =
    '<style>' +
      '.spk{max-width:1200px;}' +
      '.spk-bar{display:flex; flex-wrap:wrap; gap:10px; align-items:end; margin-bottom:14px;}' +
      '.spk-bar label{display:flex; flex-direction:column; gap:4px; font-size:.78rem; font-weight:700; color:#562915;}' +
      '.spk-bar input{border:2px solid #eee0cf; border-radius:12px; padding:8px 12px; font-family:inherit; font-size:.9rem;}' +
      '.spk-chips{display:flex; flex-wrap:wrap; gap:6px; margin:0 0 14px; font-size:.78rem;}' +
      '.spk-chips button{border:1px solid #eee0cf; background:#fff; border-radius:999px; padding:5px 12px; cursor:pointer; font-family:inherit; color:#3A1D10;}' +
      '.spk-chips button.on{background:#D03B55; color:#fff; border-color:#D03B55;}' +
      '.spk-card{display:grid; grid-template-columns:1fr 1fr; gap:12px;}' +
      '.spk-col{background:#fff; border-radius:18px; box-shadow:0 8px 24px rgba(58,29,16,.08); overflow:hidden; align-self:start;}' +
      '@media (max-width:860px){ .spk-card{grid-template-columns:1fr;} }' +
      '.spk-row{display:flex; align-items:center; gap:12px; padding:10px 14px; border-bottom:1px solid #f3e6d6; cursor:pointer;}' +
      '.spk-row:last-child{border-bottom:none;} .spk-row:hover{background:#FFF8F0;}' +
      '.spk-row input{width:20px; height:20px; accent-color:#2E8B57; flex:none;}' +
      '.spk-row .n{flex:1; min-width:0; font-weight:600; color:#3A1D10;} .spk-row .n small{display:block; font-weight:500; font-size:.74rem; opacity:.65;}' +
      '.spk-row .m{font-size:.74rem; color:#562915; opacity:.75; white-space:nowrap;}' +
      '.spk-act{display:flex; gap:10px; align-items:center; flex-wrap:wrap;}' +
      '.spk-msg{font-size:.85rem;}' +
    '</style>' +
    '<div class="spk">' +
      '<p style="font-size:.85rem; color:#562915; margin:0 0 14px;">Escolha a data do Speaking Club, marque quem participou e salve. Vale <b>20 pontos</b> no ranking do mês: o aluno precisa ir <b>pelo menos 1 vez por semana</b>.</p>' +
      '<div class="spk-bar">' +
        '<label>Data do Speaking<input type="date" id="spkData" value="' + dataSel + '"></label>' +
        '<label style="flex:1; min-width:180px;">Buscar aluno<input type="search" id="spkBusca" placeholder="Nome ou turma"></label>' +
        '<div class="spk-act">' +
          '<button type="button" class="btn btn-primary" id="spkSalvar">' + (encDoDia ? 'Salvar alterações' : 'Salvar Speaking de ' + fmt(dataSel)) + '</button>' +
          (encDoDia ? '<button type="button" class="btn btn-ghost" id="spkExcluir">Excluir este encontro</button>' : '') +
        '</div>' +
      '</div>' +
      '<p class="spk-msg" id="spkMsg" style="margin:-6px 0 10px;"></p>' +
      '<div class="spk-chips">' + (encontros.length
        ? '<span style="align-self:center; opacity:.7;">Encontros em ' + DYSE_MESES[Number(mes.slice(5, 7)) - 1] + ':</span>' +
          encontros.map(e => '<button type="button" data-d="' + e.data + '" class="' + (e.data === dataSel ? 'on' : '') + '">' + fmt(e.data) + '</button>').join('')
        : '<span style="opacity:.7;">Nenhum Speaking registrado neste mês ainda.</span>') + '</div>' +
      '<div class="spk-card" id="spkLista">' + (alunos.length ? [alunos.slice(0, Math.ceil(alunos.length / 2)), alunos.slice(Math.ceil(alunos.length / 2))].map(col => '<div class="spk-col">' + col.map(a =>
        '<label class="spk-row" data-busca="' + esc(((a.nome || '') + ' ' + (a.turma || '') + ' ' + (a.email || '')).toLowerCase()) + '">' +
          '<input type="checkbox" data-aluno="' + a.aluno_id + '"' + (presDoDia[a.aluno_id] ? ' checked' : '') + '>' +
          '<span class="n">' + esc(a.nome || a.email) + '<small>' + esc(a.turma || 'sem turma') + '</small></span>' +
          '<span class="m">' + (foiPorAluno[a.aluno_id] || 0) + ' no mês</span>' +
        '</label>').join('') + '</div>').join('') : '<p style="padding:14px; opacity:.7;">Nenhum aluno ativo.</p>') + '</div>' +
    '</div>';
  const $ = sel => container.querySelector(sel);
  $('#spkData').onchange = e => { container.dataset.data = e.target.value || hoje; dyseRenderSpeaking(container); };
  container.querySelectorAll('.spk-chips button[data-d]').forEach(b => b.onclick = () => { container.dataset.data = b.dataset.d; dyseRenderSpeaking(container); });
  $('#spkBusca').oninput = e => {
    const q = e.target.value.trim().toLowerCase();
    container.querySelectorAll('.spk-row').forEach(r => { r.style.display = !q || r.dataset.busca.indexOf(q) >= 0 ? '' : 'none'; });
  };
  $('#spkSalvar').onclick = async () => {
    const msg = $('#spkMsg');
    const marcados = [...container.querySelectorAll('#spkLista input[type="checkbox"]')].map(el => ({ aluno_id: el.dataset.aluno, presente: el.checked }));
    if(!marcados.some(p => p.presente) && !confirm('Ninguém foi marcado como presente. Salvar mesmo assim?')) return;
    msg.style.color = '#562915'; msg.textContent = 'Salvando…';
    const { error: e } = await dyseSalvarSpeaking(container.dataset.data, marcados);
    if(e){ msg.style.color = '#c0392b'; msg.textContent = 'Não foi possível salvar: ' + e.message; return; }
    await dyseRenderSpeaking(container);
    const m2 = container.querySelector('#spkMsg'); if(m2){ m2.style.color = '#2e8b57'; m2.textContent = 'Speaking salvo! Já conta no ranking.'; }
  };
  const exc = $('#spkExcluir');
  if(exc) exc.onclick = async () => {
    if(!confirm('Excluir o Speaking de ' + fmt(dataSel) + ' e as presenças marcadas nele?')) return;
    const { error: e } = await dyseExcluirSpeaking(dataSel);
    if(e){ $('#spkMsg').style.color = '#c0392b'; $('#spkMsg').textContent = 'Não foi possível excluir: ' + e.message; return; }
    dyseRenderSpeaking(container);
  };
}

/* ======================================================================
   GESTÃO — turmas, matérias e permissões (usado por /gestao.html e,
   pra leitura, também por /professora.html e /area-do-aluno.html)
   ====================================================================== */

/* ---------- Turmas ---------- */
async function dyseListTurmas(){
  const { data, error } = await sb.from('turmas').select('*').order('name', { ascending: true });
  return error ? [] : data;
}

/* "encontros" é a fonte de verdade da agenda da turma — um item por
   encontro semanal ({dia, horario}), pra suportar dias com horários
   DIFERENTES entre si (turma VIP terça 13:30 + quinta 16:30, por
   exemplo). dias_semana/horario são derivados aqui só como resumo legado
   (dias_semana = todos os dias; horario = o do primeiro encontro). */
async function dyseCreateTurma(name, description, capacidade, encontros){
  const diasSemana = [...new Set((encontros || []).map(en => en.dia))];
  const horario = (encontros && encontros[0]) ? encontros[0].horario : null;
  const { data, error } = await sb.from('turmas').insert({
    name, description, capacidade: capacidade || null,
    dias_semana: diasSemana, horario, encontros: encontros || []
  }).select('*').maybeSingle();
  return { data, error };
}

async function dyseUpdateTurma(id, fields){
  const { error } = await sb.from('turmas').update(fields).eq('id', id);
  return { error };
}

async function dyseDeleteTurma(id){
  const { error } = await sb.from('turmas').delete().eq('id', id);
  return { error };
}

async function dyseGetTurmaPorId(turmaId){
  if(!turmaId) return null;
  const { data, error } = await sb.from('turmas').select('*').eq('id', turmaId).maybeSingle();
  return error ? null : data;
}

/* Link do Google Meet da turma — único por turma. Passa por uma RPC
   "security definer" (em vez de policy de UPDATE direta em turmas) porque
   quem chama normalmente é a professora, que só pode mexer nesse campo,
   não na turma inteira; a função valida teacher_can_see_turma/is_admin
   antes de gravar (seção 29 do schema). */
/* Graduação da turma (seção 42) — só a gestão. */
async function dyseGraduarTurma(turmaId){
  const { data, error } = await sb.rpc('graduar_turma', { p_turma: turmaId });
  return { data, error };
}
async function dyseListGraduacoes(turmaId){
  const { data, error } = await sb.from('turma_graduacoes').select('*').eq('turma_id', turmaId).order('graduada_em', { ascending: false });
  return { data: data || [], error };
}
async function dyseAtualizarLinkDriveTurma(turmaId, link){
  const { error } = await sb.rpc('atualizar_link_drive_turma', { turma_id_param: turmaId, link_param: link || '' });
  return { error };
}
async function dyseAtualizarLinkMeetTurma(turmaId, link){
  const { error } = await sb.rpc('atualizar_link_meet_turma', { turma_id_param: turmaId, link_param: link || '' });
  return { error };
}

/* ---------- Matérias ---------- */
async function dyseListMaterias(){
  const { data, error } = await sb.from('materias').select('*').order('name', { ascending: true });
  return error ? [] : data;
}

async function dyseUpdateMateriaDescricao(slug, description){
  const { error } = await sb.from('materias').update({ description: description || null }).eq('slug', slug);
  return { error };
}

async function dyseDeleteMateria(slug){
  const { error } = await sb.from('materias').delete().eq('slug', slug);
  return { error };
}

/* ---------- Matérias liberadas por turma ---------- */
async function dyseListAllTurmaMaterias(){
  const { data, error } = await sb.from('turma_materias').select('*');
  return error ? [] : data;
}

async function dyseSetTurmaMateria(turmaId, materiaSlug, enabled){
  if(enabled){
    // upsert idempotente: se a linha já existir (a tela pode estar dessincronizada
    // do banco), não estoura "duplicate key value violates unique constraint".
    const { error } = await sb.from('turma_materias')
      .upsert({ turma_id: turmaId, materia_slug: materiaSlug }, { onConflict: 'turma_id,materia_slug', ignoreDuplicates: true });
    return { error };
  }
  const { error } = await sb.from('turma_materias').delete().eq('turma_id', turmaId).eq('materia_slug', materiaSlug);
  return { error };
}

/* ---------- Turmas permitidas por professor ---------- */
async function dyseListAllTeacherTurmas(){
  const { data, error } = await sb.from('teacher_turmas').select('*');
  return error ? [] : data;
}

/* Turmas do professor logado (sem argumento) — usado no painel da professora. */
async function dyseListMyTurmas(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb.from('teacher_turmas').select('turma_id').eq('teacher_id', session.user.id);
  if(error || !data) return [];
  // Turma arquivada (seção 49: todos os alunos cancelados) some do painel do
  // professor e libera a agenda dele. A gestão continua vendo tudo.
  if(!data.length) return data;
  const { data: arq } = await sb.from('turmas').select('id, arquivada').in('id', data.map(d => d.turma_id));
  const fora = new Set((arq || []).filter(t => t.arquivada === true).map(t => t.id));
  return data.filter(d => !fora.has(d.turma_id));
}

/* [Gestão] arquiva/desarquiva uma turma à mão (seção 49). */
async function dyseSetTurmaArquivada(turmaId, arquivada){
  const { error } = await sb.from('turmas').update(arquivada
    ? { arquivada: true, arquivada_em: new Date().toISOString(), arquivada_motivo: 'manual' }
    : { arquivada: false, arquivada_em: null, arquivada_motivo: null }).eq('id', turmaId);
  return { error };
}

/* [Gestão] histórico de saídas de alunos das turmas (cancelado/encerrado). */
async function dyseListTurmaSaidas(){
  const { data, error } = await sb.from('turma_alunos_saidas').select('*').order('saiu_em', { ascending: false });
  return error ? [] : (data || []);
}

async function dyseSetTeacherTurma(teacherId, turmaId, enabled){
  if(enabled){
    const { error } = await sb.from('teacher_turmas').insert({ teacher_id: teacherId, turma_id: turmaId });
    return { error };
  }
  const { error } = await sb.from('teacher_turmas').delete().eq('teacher_id', teacherId).eq('turma_id', turmaId);
  return { error };
}

/* ---------- Disponibilidade do professor (agenda de horários livres) ---------- */
async function dyseListMyDisponibilidade(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb.from('professor_disponibilidade').select('*').eq('teacher_id', session.user.id);
  return error ? [] : data;
}

/* Todas as linhas, de todos os professores — usado na aba Professores da gestão. */
async function dyseListAllDisponibilidade(){
  const { data, error } = await sb.from('professor_disponibilidade').select('*');
  return error ? [] : data;
}

async function dyseSetDisponibilidade(diaSemana, horario, disponivel){
  const session = await dyseGetSession();
  if(!session) return { error: new Error('Sem sessão.') };
  if(disponivel){
    const { error } = await sb.from('professor_disponibilidade').insert({ teacher_id: session.user.id, dia_semana: diaSemana, horario });
    return { error };
  }
  const { error } = await sb.from('professor_disponibilidade').delete()
    .eq('teacher_id', session.user.id).eq('dia_semana', diaSemana).eq('horario', horario);
  return { error };
}

/* ---------- Sugestões de troca de horário de turma ---------- */
async function dyseCreateHorarioSugestao({ turma_id, teacher_id, dias_semana_sugerido, horario_sugerido, mensagem }){
  const session = await dyseGetSession();
  if(!session) return { error: new Error('Sem sessão.') };
  const { data, error } = await sb.from('horario_sugestoes').insert({
    turma_id, teacher_id, criado_por: session.user.id,
    dias_semana_sugerido, horario_sugerido, mensagem: mensagem || null
  }).select('*').maybeSingle();
  return { data, error };
}

/* Sugestões pendentes do professor logado — usado no painel da professora. */
async function dyseListMinhasSugestoesPendentes(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb.from('horario_sugestoes').select('*')
    .eq('teacher_id', session.user.id).eq('status', 'pendente')
    .order('created_at', { ascending: true });
  return error ? [] : data;
}

/* Todas as sugestões de um professor (pendente + contraproposta + histórico) — gestão. */
async function dyseListSugestoesDoProfessor(teacherId){
  const { data, error } = await sb.from('horario_sugestoes').select('*')
    .eq('teacher_id', teacherId).order('created_at', { ascending: false });
  return error ? [] : data;
}

/* Rejeitar ou contrapropor — o professor é dono da linha, RLS permite o
   update direto (só "aceitar" a sugestão original precisa de service_role,
   ver api/aceitar-horario-sugestao.js, porque isso também muda "turmas"). */
async function dyseResponderSugestao(id, fields){
  const { error } = await sb.from('horario_sugestoes').update({ ...fields, respondido_at: new Date().toISOString() }).eq('id', id);
  return { error };
}

/* Gestão aceitando uma contraproposta do professor — ela já tem permissão
   direta em "turmas" e "horario_sugestoes", não precisa de service_role. */
async function dyseAceitarContraproposta(sugestao){
  const diasResposta = sugestao.dias_semana_resposta || [];
  const encontros = diasResposta.map(dia => ({ dia, horario: sugestao.horario_resposta }));
  const { error: turmaError } = await dyseUpdateTurma(sugestao.turma_id, {
    dias_semana: diasResposta, horario: sugestao.horario_resposta, encontros
  });
  if(turmaError) return { error: turmaError };
  const { error } = await sb.from('horario_sugestoes').update({ status: 'aceito', respondido_at: new Date().toISOString() }).eq('id', sugestao.id);
  return { error };
}

/* ---------- Perfis por papel (alunos / professoras) ---------- */
/* Comparação tolerante a maiúsculas/espaço extra (mesmo motivo do
   dyseIsTeacher/dyseIsAdmin): um ".eq('role', role)" exato deixaria de fora
   contas cujo "role" foi digitado com variação no Table Editor do Supabase.
   Pedir role='teacher' também traz quem tem role diferente (ex: "admin")
   mas o flag also_teacher=true — mesmo critério de dyseIsTeacher(), pra
   essas contas aparecerem nas listas de professor (turmas, vínculo
   financeiro etc.) igual a qualquer outra professora. */
async function dyseListProfilesByRole(role){
  const { data, error } = await sb.from('profiles').select('*').order('full_name', { ascending: true });
  if(error || !data) return [];
  const target = String(role).trim().toLowerCase();
  return data.filter(p => {
    if(target === 'teacher') return dyseIsTeacher(p);
    if(target === 'student') return dyseIsStudent(p);
    return String(p.role || '').trim().toLowerCase() === target;
  });
}

/* ---------- Contas (quem não é "student" puro: admin/financeiro/teacher) ----------
   Tela "Contas" em gestao.html — deixa a gestão marcar also_teacher/also_student
   e vincular turma pra essas contas, tudo pela tela (antes só dava pelo Table
   Editor do Supabase, ver seção final de supabase-schema.sql). */
async function dyseListGestaoAccounts(){
  const { data, error } = await sb.from('profiles').select('*').order('full_name', { ascending: true });
  if(error || !data) return [];
  return data.filter(p => String(p.role || '').trim().toLowerCase() !== 'student');
}

async function dyseSetAlsoTeacher(profileId, value){
  const { error } = await sb.from('profiles').update({ also_teacher: !!value }).eq('id', profileId);
  return { error };
}

async function dyseSetAlsoStudent(profileId, value){
  const { error } = await sb.from('profiles').update({ also_student: !!value }).eq('id', profileId);
  return { error };
}

async function dyseSetStudentTurma(studentId, turmaId){
  const { error } = await sb.from('profiles').update({ turma_id: turmaId }).eq('id', studentId);
  return { error };
}

/* ---------- Quais atividades de uma matéria a gestão libera pro professor ----------
   Sem "aula", traz todas as aulas da matéria de uma vez (útil pra montar o
   accordion inteiro com uma query só). */
async function dyseListMateriaActivities(materiaSlug, aula){
  let query = sb.from('materia_activities').select('*').eq('materia_slug', materiaSlug);
  if(aula !== undefined && aula !== null) query = query.eq('aula', aula);
  const { data, error } = await query;
  return error ? [] : data;
}

async function dyseListAllMateriaActivities(){
  const { data, error } = await sb.from('materia_activities').select('*');
  return error ? [] : data;
}

async function dyseSetMateriaActivityReleased(materiaSlug, activityNum, released, aula = 1){
  const { error } = await sb
    .from('materia_activities')
    .upsert(
      { materia_slug: materiaSlug, aula, activity_num: activityNum, released_to_teachers: released, updated_at: new Date().toISOString() },
      { onConflict: 'materia_slug,aula,activity_num' }
    );
  return { error };
}

/* ---------- Catálogo de cursos (professora.html + area-do-aluno.html) ----------
   Fonte única pras duas telas — antes cada uma tinha seu próprio array
   "COURSES" hardcoded (e podiam divergir). "nivel_aulas" já tem a lista
   real de aulas por matéria (numero/topico); o nome/descrição do curso em
   si (que não muda por aula, não faz sentido morar no banco linha a linha)
   fica num manifesto mínimo aqui do lado do código. */
/* ---------- [Gestão] adicionar uma nova aula a qualquer matéria com currículo ----------
   Usado pelo botão "+ Adicionar aula" no modal de Material (gestao.html) —
   genérico, funciona pra A1, TOEFL ou qualquer matéria futura. */
async function dyseCreateNivelAula(materiaSlug, numero, topico, materialUrl){
  const { data, error } = await sb
    .from('nivel_aulas')
    .insert({ materia_slug: materiaSlug, numero: numero, topico: topico, material_url: materialUrl || null })
    .select('*')
    .maybeSingle();
  dyseLimparCacheNivelAulas();
  return { data, error };
}

/* Material extra: inserir no número N quando ele já existe empurra N, N+1...
   uma posição pra baixo (1-a 2-b 3-c + "1-E" = 1-E 2-a 3-b 4-c). Renumera do
   maior pro menor, um por vez, pra nunca bater na unique (materia_slug, numero).
   As ligações por turma (turma_aula_material) usam o id do item, não o número,
   então links/ativo/ministrada de cada item acompanham o item. Só pra material
   extra: nos níveis o número da aula amarra atividades e Registro de Classe. */
async function dyseInserirItemMaterialExtra(materiaSlug, numero, topico, materialUrl){
  const { data: seguintes, error: listError } = await sb
    .from('nivel_aulas')
    .select('id, numero')
    .eq('materia_slug', materiaSlug)
    .gte('numero', numero)
    .order('numero', { ascending: false });
  if(listError) return { error: listError };
  for(const item of (seguintes || [])){
    const { error } = await sb.from('nivel_aulas').update({ numero: item.numero + 1 }).eq('id', item.id);
    if(error){ dyseLimparCacheNivelAulas(); return { error }; }
  }
  return dyseCreateNivelAula(materiaSlug, numero, topico, materialUrl);
}

/* ---------- [Gestão] criar um MATERIAL EXTRA ----------
   Material extra (ex: "Material Black Friday") é uma matéria com itens
   numerados (nivel_aulas: título + link do slide), igual a um nível — mesma
   tela de Material, mesma liberação por turma (Matérias liberadas), mesma
   visão do aluno. Única diferença: "sem_registro" = true, então NÃO aparece
   no Registro de Classe nem no Report Card (é reforço, não currículo).
   total_aulas = 0 só pra ele entrar na lista de matérias com aulas
   (dyseListNiveis); os itens ficam todos ativos por padrão (ver
   dyseAulaAtivaPadrao). Slug gerado do nome, com sufixo se já existir. */
/* Matéria REGULAR (nível com Registro de Classe), criada vazia (0 aulas):
   as aulas entram pelo modal de Material ou pela pasta central do Drive,
   que também atualiza total_aulas. Mesmo gerador de slug do extra. */
async function dyseCreateMateriaRegular(nome, descricao){
  return dyseCreateMaterialExtraMateria(nome, descricao, false);
}

async function dyseCreateMaterialExtraMateria(nome, descricao, semRegistro){
  if(semRegistro === undefined) semRegistro = true;
  const base = (nome || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'material';
  const { data: existentes } = await sb.from('materias').select('slug').like('slug', base + '%');
  const usados = new Set((existentes || []).map(r => r.slug));
  let slug = base, n = 2;
  while(usados.has(slug)) slug = base + '-' + (n++);
  const { data, error } = await sb
    .from('materias')
    .insert({ slug: slug, name: nome, description: descricao || null, total_aulas: 0, sem_registro: !!semRegistro })
    .select('*')
    .maybeSingle();
  return { data, error };
}

/* ======================================================================
   FINANCEIRO — modalidades/valores, vínculo financeiro do aluno,
   mensalidades, pagamentos, gastos e fechamento mensal.
   Usado por /gestao.html (visão completa) e /professora.html (só os
   próprios dados — a RLS já restringe, mas filtramos aqui também).
   ====================================================================== */

/* ---------- Utilitários de data ---------- */
/* Mês de competência sempre como "YYYY-MM-01" — chave padrão usada em
   todas as tabelas financeiras. */
function dyseMesCompetencia(d){
  const date = d ? new Date(d) : new Date();
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return y + '-' + m + '-01';
}

/* "new Date()" sem argumento aqui é proposital (não é string ISO sendo
   reinterpretada) — mas toISOString() converte pra UTC, o que troca a data
   errado à noite (fusos atrás de UTC, como o Brasil) perto da virada do dia.
   Usa os getters locais em vez disso, pra "hoje" bater com o calendário
   local do usuário. */
function dyseHoje(){
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

/* Último dia (YYYY-MM-DD) do mês de competência informado (sempre "YYYY-MM-01").
   Construído só com Date.UTC/getUTC*, nunca misturando uma string ISO
   "parseada como UTC" com getters/setters que leem em horário local — essa
   mistura é o erro clássico que fazia esta conta "voltar" pro dia 1 em fusos
   atrás de UTC (Brasil incluído), cortando fora qualquer aluno cujo período
   não começasse exatamente no dia 1. */
function dyseFimDoMes(mes){
  const [y, m] = mes.split('-').map(Number);
  const proximoMes = m === 12 ? 1 : m + 1;
  const anoProximo = m === 12 ? y + 1 : y;
  const ultimoDia = new Date(Date.UTC(anoProximo, proximoMes - 1, 0)).getUTCDate();
  return y + '-' + String(m).padStart(2,'0') + '-' + String(ultimoDia).padStart(2,'0');
}

/* Último mês de competência (YYYY-MM-01) coberto pela quantidade de
   parcelas de um período do histórico financeiro. Ex: data_inicio em
   agosto/2026 com 6 parcelas cobre até janeiro/2027 (ago,set,out,nov,dez,jan)
   — fevereiro em diante não gera mais mensalidade pra esse período. Sem
   quantidade_parcelas definida, o período não tem prazo (retorna null). */
function dyseUltimoMesPago(historicoRow){
  if(!historicoRow.quantidade_parcelas) return null;
  const [y, m] = historicoRow.data_inicio.split('-').map(Number);
  const idx = (m - 1) + (Number(historicoRow.quantidade_parcelas) - 1);
  const ano = y + Math.floor(idx / 12);
  const mesNum = (idx % 12) + 1;
  return ano + '-' + String(mesNum).padStart(2,'0') + '-01';
}

/* ---------- Modalidades (catálogo) ---------- */
async function dyseListModalidades(){
  const { data, error } = await sb.from('modalidades').select('*').order('name', { ascending: true });
  return error ? [] : data;
}

async function dyseCreateModalidade(slug, name, isCustomValue){
  const { data, error } = await sb
    .from('modalidades')
    .insert({ slug, name, is_custom_value: !!isCustomValue })
    .select('*')
    .maybeSingle();
  return { data, error };
}

async function dyseUpdateModalidade(id, fields){
  const { error } = await sb.from('modalidades').update(fields).eq('id', id);
  return { error };
}

/* ---------- Valores pagos ao professor por modalidade (histórico versionado) ----------
   Sem "modalidadeId", traz o histórico de todas as modalidades. */
async function dyseListModalidadeValores(modalidadeId){
  let query = sb.from('modalidade_valores').select('*').order('vigente_desde', { ascending: false });
  if(modalidadeId) query = query.eq('modalidade_id', modalidadeId);
  const { data, error } = await query;
  return error ? [] : data;
}

/* Insere uma NOVA versão do valor — nunca sobrescreve uma já existente,
   preservando o cálculo dos meses anteriores. */
async function dyseSetModalidadeValor(modalidadeId, valorProfessor, vigenteDesde){
  const session = await dyseGetSession();
  const { data, error } = await sb
    .from('modalidade_valores')
    .insert({
      modalidade_id: modalidadeId,
      valor_professor: valorProfessor,
      vigente_desde: vigenteDesde || dyseMesCompetencia(),
      criado_por: session ? session.user.id : null
    })
    .select('*')
    .maybeSingle();
  return { data, error };
}

/* Valor vigente de uma modalidade num mês: a linha de "vigente_desde" mais
   recente que seja <= o mês informado. */
function dyseValorVigente(valoresDaModalidade, mesCompetencia){
  const alvo = mesCompetencia || dyseMesCompetencia();
  const candidatos = (valoresDaModalidade || [])
    .filter(v => v.vigente_desde <= alvo)
    .sort((a, b) => b.vigente_desde.localeCompare(a.vigente_desde));
  return candidatos.length ? Number(candidatos[0].valor_professor) : null;
}

/* ---------- Vínculo financeiro aluno↔professor↔modalidade (histórico por período) ----------
   Sem "alunoId", traz o histórico de todos os alunos. */
async function dyseListAlunoFinanceiroHistorico(alunoId){
  // Ordena por data_inicio e, em caso de empate (mais de uma edição no mesmo
  // dia — comum em testes), por "id" como critério de desempate: garante que
  // a edição mais recente sempre "ganha" de forma determinística, em vez de
  // depender da ordem que o banco devolve linhas com data_inicio igual.
  let query = sb.from('aluno_financeiro_historico').select('*').order('data_inicio', { ascending: false }).order('id', { ascending: false });
  if(alunoId) query = query.eq('aluno_id', alunoId);
  const { data, error } = await query;
  return error ? [] : data;
}

/* Período aberto (data_fim nula) de um aluno dentro de um histórico já carregado. */
function dyseFindPeriodoAberto(historicoDoAluno){
  return (historicoDoAluno || []).find(h => !h.data_fim) || null;
}

/* Situações que continuam gerando mensalidade: "ativo" e "pausado" (pausado
   = mensalidade atrasada, a cobrança NÃO some, só bloqueia o acesso do aluno).
   "cancelado" e "encerrado" param de gerar. */
function dyseSituacaoGeraMensalidade(situacao){
  return situacao === 'ativo' || situacao === 'pausado';
}

/* Período "vazio" (data_fim antes de data_inicio): sobra de troca feita no
   mesmo dia em que o período começou. Não cobre dia nenhum, então nunca
   entra em cálculo de mensalidade (senão vira um 2º período no mês e cai
   no rateio de troca de professor). */
function dysePeriodoVazio(h){
  return !!(h && h.data_fim && h.data_fim < h.data_inicio);
}

/* Cria/edita o vínculo financeiro do aluno. Trocar professor, modalidade OU
   situação fecha o período aberto atual (data_fim = ontem) e abre um novo a
   partir de hoje — preserva o histórico (ex: um aluno cancelado e depois
   reativado fica com um período "cancelado de X a Y" registrado pra
   sempre, em vez de a reativação apagar esse intervalo). Editar só
   valor/data de início/parcelas/observação/contrato no período aberto
   atual (sem trocar situação) atualiza a própria linha, sem gerar uma
   versão nova a cada pequena edição. */
async function dyseSetAlunoFinanceiro(alunoId, campos){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;
  const historico = await dyseListAlunoFinanceiroHistorico(alunoId);
  const aberto = dyseFindPeriodoAberto(historico);

  const professorNovo = campos.professor_id || null;
  const situacaoNova = campos.situacao || 'ativo';
  const abreNovoPeriodo = aberto && (
    (aberto.professor_id || null) !== professorNovo ||
    aberto.modalidade_id !== campos.modalidade_id ||
    aberto.situacao !== situacaoNova
  );

  /* Data de cancelamento (cancelado/encerrado): o período que deixa de gerar
     pagamento fecha no dia ANTERIOR a ela e o período cancelado começa nela —
     o rateio do professor (fatorProporcionalPeriodo) conta as aulas até
     data_fim. Sem a data, mantém o comportamento antigo (fecha ontem). */
  const ehSaida = situacaoNova === 'cancelado' || situacaoNova === 'encerrado';
  const dataCancelamento = ehSaida ? (campos.data_cancelamento || null) : null;
  const diaAnterior = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  };
  // Já estava cancelado/encerrado: a data se refere ao fim do período ANTERIOR
  // (o que gerava pagamento), não ao período de saída aberto.
  const jaEstavaFora = !!aberto && (aberto.situacao === 'cancelado' || aberto.situacao === 'encerrado');
  if(dataCancelamento){
    if(dataCancelamento > dyseHoje()) return { error: { message: 'A data de cancelamento não pode ser no futuro.' } };
    // Período que "termina" com o cancelamento: o aberto (se está saindo agora)
    // ou o anterior a ele (se já estava cancelado e a data está sendo corrigida).
    const periodoQueFecha = (aberto && !jaEstavaFora)
      ? aberto
      : historico.filter(h => h.data_fim && (!aberto || h.id !== aberto.id) && dyseSituacaoGeraMensalidade(h.situacao))[0] || null;
    if(periodoQueFecha && dataCancelamento < periodoQueFecha.data_inicio){
      return { error: { message: 'A data de cancelamento não pode ser antes do início do vínculo (' + periodoQueFecha.data_inicio.split('-').reverse().join('/') + ').' } };
    }
    if(jaEstavaFora && periodoQueFecha && periodoQueFecha.data_fim !== diaAnterior(dataCancelamento)){
      // Data de cancelamento movida para DEPOIS: primeiro empurra o início do
      // período cancelado, senão o anterior estendido ficaria por cima dele
      // (o banco recusa períodos sobrepostos).
      if(aberto.data_inicio < dataCancelamento){
        const { error: movError } = await sb
          .from('aluno_financeiro_historico')
          .update({ data_inicio: dataCancelamento })
          .eq('id', aberto.id);
        if(movError) return { error: movError };
      }
      const { error: fixError } = await sb
        .from('aluno_financeiro_historico')
        .update({ data_fim: diaAnterior(dataCancelamento) })
        .eq('id', periodoQueFecha.id);
      if(fixError) return { error: fixError };
      await dyseLogAlunoFinanceiroEvento(alunoId, aberto.id, 'Data de cancelamento ajustada para ' + dataCancelamento.split('-').reverse().join('/') + '.', userId);
    }
    campos = Object.assign({}, campos, { data_inicio: dataCancelamento });
  }

  if(aberto && !abreNovoPeriodo){
    /* Mudar a data de início do período aberto para trás (ex.: troca de
       professor lançada com atraso, início corrigido para 18/11) não pode
       deixar o período anterior "por cima" dele: ajusta o fim do anterior
       para o dia antes do novo início. Se o novo início for antes até do
       começo do anterior, recusa (o anterior ficaria invertido). */
    const novoInicio = campos.data_inicio || aberto.data_inicio;
    if(novoInicio !== aberto.data_inicio){
      const sobrepostos = historico.filter(h => h.id !== aberto.id && !dysePeriodoVazio(h) && h.data_fim && h.data_fim >= novoInicio);
      for(const h of sobrepostos){
        if(novoInicio <= h.data_inicio){
          return { error: { message: 'A data de início (' + novoInicio.split('-').reverse().join('/') + ') não pode ser antes do começo do período anterior (' + h.data_inicio.split('-').reverse().join('/') + ').' } };
        }
      }
      for(const h of sobrepostos){
        const { error: fixError } = await sb
          .from('aluno_financeiro_historico')
          .update({ data_fim: diaAnterior(novoInicio) })
          .eq('id', h.id);
        if(fixError) return { error: fixError };
      }
    }
    const { error } = await sb
      .from('aluno_financeiro_historico')
      .update({
        valor_mensal_aluno: campos.valor_mensal_aluno,
        valor_professor_customizado: campos.valor_professor_customizado ?? null,
        data_inicio: campos.data_inicio || aberto.data_inicio,
        quantidade_parcelas: campos.quantidade_parcelas ?? null,
        observacao: campos.observacao || null,
        contrato_inicio: campos.contrato_inicio || null,
        contrato_fim: campos.contrato_fim || null
      })
      .eq('id', aberto.id);
    if(!error){
      await dyseLogAlunoFinanceiroObservacao(alunoId, aberto.id, campos.observacao, aberto.observacao, userId);
      await dyseAplicarSituacaoNoPerfil(alunoId, situacaoNova);
    }
    return { error };
  }

  /* Início do período novo. Regra: períodos NUNCA se sobrepõem — o novo
     começa exatamente no dia seguinte ao fim do anterior.
     - cancelado/encerrado com data: começa na data de cancelamento;
     - troca com data informada DEPOIS do início do período aberto (ex.:
       troca de professor desde 18/11): começa nessa data;
     - qualquer outro caso (pausar, reativar, data do formulário igual ou
       anterior ao início do período aberto, como o 01/08 que vinha
       preenchido): começa hoje.
     Antes, o período novo herdava a data do formulário (ex.: 01/08) e o
     anterior fechava "ontem" — os dois cobriam os mesmos meses e o
     professor recebia o mês cheio (caso Julia Mara, dez/2026). */
  let inicioNovo = campos.data_inicio || dyseHoje();
  if(aberto && abreNovoPeriodo){
    if(dataCancelamento && !jaEstavaFora) inicioNovo = dataCancelamento;
    else if(!(campos.data_inicio && campos.data_inicio > aberto.data_inicio)) inicioNovo = dyseHoje();
    if(inicioNovo <= aberto.data_inicio){
      // Troca no mesmo dia em que o período aberto começou: ele vira um
      // período vazio (fim = véspera do início), ignorado nos cálculos.
      inicioNovo = aberto.data_inicio;
    }
    const { error: closeError } = await sb
      .from('aluno_financeiro_historico')
      .update({ data_fim: diaAnterior(inicioNovo) })
      .eq('id', aberto.id);
    if(closeError) return { error: closeError };
  }

  const { data, error } = await sb
    .from('aluno_financeiro_historico')
    .insert({
      aluno_id: alunoId,
      professor_id: professorNovo,
      modalidade_id: campos.modalidade_id,
      valor_mensal_aluno: campos.valor_mensal_aluno,
      valor_professor_customizado: campos.valor_professor_customizado ?? null,
      situacao: campos.situacao || 'ativo',
      data_inicio: inicioNovo,
      quantidade_parcelas: campos.quantidade_parcelas ?? null,
      observacao: campos.observacao || null,
      contrato_inicio: campos.contrato_inicio || null,
      contrato_fim: campos.contrato_fim || null,
      criado_por: userId
    })
    .select('*')
    .maybeSingle();
  if(!error){
    await dyseLogAlunoFinanceiroObservacao(alunoId, data ? data.id : null, campos.observacao, aberto ? aberto.observacao : null, userId);
    const situacaoAnterior = aberto ? (aberto.situacao || 'ativo') : 'ativo';
    if(situacaoAnterior !== situacaoNova){
      await dyseLogAlunoFinanceiroEvento(
        alunoId,
        data ? data.id : null,
        'Situação alterada de "' + situacaoAnterior + '" para "' + situacaoNova + '"' +
          (dataCancelamento ? ' em ' + dataCancelamento.split('-').reverse().join('/') : '') + '.',
        userId
      );
      if(situacaoNova === 'pausado'){
        const { data: perfilAluno } = await sb.from('profiles').select('full_name').eq('id', alunoId).maybeSingle();
        const nome = (perfilAluno && perfilAluno.full_name) || 'O aluno';
        await dyseCriarAviso({
          tipo: 'aluno_pausado',
          titulo: 'Aluno pausado (mensalidade atrasada)',
          corpo: nome + ' foi pausado por mensalidade atrasada. O acesso ao painel do aluno fica bloqueado e a professora não faz a chamada dele até regularizar. A cobrança da mensalidade continua sendo gerada normalmente.',
          aluno_id: alunoId
        }, userId);
      }
    }
    await dyseAplicarSituacaoNoPerfil(alunoId, situacaoNova);
  }
  return { data, error };
}

/* Registro datado de um evento do vínculo financeiro (ex: troca de situação)
   no mesmo "Histórico de observações". Sempre insere (não deduplica). */
async function dyseLogAlunoFinanceiroEvento(alunoId, periodoId, texto, userId){
  const t = (texto || '').trim();
  if(!t) return;
  await sb.from('aluno_financeiro_observacoes').insert({
    aluno_id: alunoId,
    periodo_id: periodoId || null,
    observacao: t,
    registrado_por: userId || null
  });
}

/* Espelha a situação do período aberto no profiles (profiles.situacao_financeira)
   e, se for cancelado/encerrado, tira o aluno da turma. Escreve direto no banco
   (não depende do cache do cliente). O espelho existe pra a professora ver
   "(pausado)" na chamada sem precisar ler aluno_financeiro_historico. */
async function dyseAplicarSituacaoNoPerfil(alunoId, situacao){
  const sit = situacao || 'ativo';
  const { data: perfil } = await sb.from('profiles').select('turma_id, situacao_financeira').eq('id', alunoId).maybeSingle();
  const patch = {};
  if(!perfil || perfil.situacao_financeira !== sit) patch.situacao_financeira = sit;
  if((sit === 'cancelado' || sit === 'encerrado') && perfil && perfil.turma_id) patch.turma_id = null;
  if(Object.keys(patch).length) await sb.from('profiles').update(patch).eq('id', alunoId);
}

/* Cria um aviso no mural da coordenação (tabela avisos). */
async function dyseCriarAviso(aviso, userId){
  if(!aviso || !aviso.tipo || !aviso.titulo) return;
  await sb.from('avisos').insert({
    tipo: aviso.tipo,
    titulo: aviso.titulo,
    corpo: aviso.corpo || null,
    aluno_id: aviso.aluno_id || null,
    criado_por: userId || null
  });
}

/* Lista os avisos da coordenação (mais recentes primeiro) já marcando quais o
   usuário logado leu. Só admin/financeiro conseguem ler (RLS). */
async function dyseListAvisos(limite){
  const session = await dyseGetSession();
  const uid = session ? session.user.id : null;
  const [avisosResp, lidosResp] = await Promise.all([
    sb.from('avisos').select('*').order('criado_em', { ascending: false }).limit(limite || 50),
    uid ? sb.from('avisos_lidos').select('aviso_id').eq('user_id', uid) : Promise.resolve({ data: [] })
  ]);
  if(avisosResp.error) return [];
  const lidoSet = new Set((lidosResp.data || []).map(l => l.aviso_id));
  return (avisosResp.data || []).map(a => ({ ...a, lido: lidoSet.has(a.id) }));
}

async function dyseMarcarAvisoLido(avisoId){
  const session = await dyseGetSession();
  if(!session) return;
  await sb.from('avisos_lidos').upsert({ aviso_id: avisoId, user_id: session.user.id }, { onConflict: 'aviso_id,user_id' });
}

async function dyseMarcarTodosAvisosLidos(avisoIds){
  const session = await dyseGetSession();
  if(!session || !avisoIds || !avisoIds.length) return;
  await sb.from('avisos_lidos').upsert(
    avisoIds.map(id => ({ aviso_id: id, user_id: session.user.id })),
    { onConflict: 'aviso_id,user_id' }
  );
}

/* Log somente-inserção da observação a cada "Salvar" no modal Financeiro.
   Só grava quando o texto está preenchido E é diferente da observação que já
   estava no período (evita duplicar a mesma nota quando o save foi só pra
   mudar valor/contrato). observacaoAnterior = null força o registro (período
   novo). */
async function dyseLogAlunoFinanceiroObservacao(alunoId, periodoId, observacao, observacaoAnterior, userId){
  const texto = (observacao || '').trim();
  if(!texto || texto === (observacaoAnterior || '').trim()) return;
  await sb.from('aluno_financeiro_observacoes').insert({
    aluno_id: alunoId,
    periodo_id: periodoId || null,
    observacao: texto,
    registrado_por: userId || null
  });
}

async function dyseListAlunoFinanceiroObservacoes(alunoId){
  const { data, error } = await sb
    .from('aluno_financeiro_observacoes')
    .select('*')
    .eq('aluno_id', alunoId)
    .order('registrado_em', { ascending: false });
  return error ? [] : data;
}

/* Situação financeira do próprio aluno logado (período aberto) — usada pra
   bloquear o painel do aluno quando "pausado" (existem débitos). A RLS
   "aluno ve o proprio historico financeiro" (supabase-schema.sql) permite
   ler só a própria linha. */
async function dyseGetMinhaSituacaoFinanceira(){
  const session = await dyseGetSession();
  if(!session) return null;
  const { data, error } = await sb
    .from('aluno_financeiro_historico')
    .select('situacao')
    .eq('aluno_id', session.user.id)
    .is('data_fim', null)
    .order('data_inicio', { ascending: false })
    .limit(1)
    .maybeSingle();
  if(error || !data) return null;
  return data.situacao;
}

/* ======================================================================
   MENU DO ALUNO — selinhos de "algo novo" (badges de notificação)
   ----------------------------------------------------------------------
   area-do-aluno.html é quem calcula os contadores (cursos+material /
   report card / financeiro) e publica em localStorage com
   dyseAlunoSetCounts(). Qualquer outra tela do aluno (calendário, listas
   de atividade A1/TOEFL) só LÊ esse cache e pinta os selinhos com
   dyseAlunoRenderBadges() — sem recalcular nada. O "visto" por seção é
   gravado quando o aluno abre aquela seção na área do aluno; enquanto o
   contador estiver acima do "visto", o selinho aparece em todo menu.
   Chave de "visto" = a mesma que area-do-aluno.html já usa
   (dyse_aluno_seen_<uid>), então os dois lados ficam sincronizados.
   ====================================================================== */
const DYSE_ALUNO_VIEWS = ['atividades', 'reportcard', 'financeiro'];
function dyseAlunoCountsKey(uid){ return 'dyse_aluno_counts_' + (uid || 'anon'); }
function dyseAlunoSeenKey(uid){ return 'dyse_aluno_seen_' + (uid || 'anon'); }
function dyseAlunoGetCounts(uid){ try{ return JSON.parse(localStorage.getItem(dyseAlunoCountsKey(uid)) || '{}') || {}; }catch(e){ return {}; } }
function dyseAlunoSetCounts(uid, counts){ try{ localStorage.setItem(dyseAlunoCountsKey(uid), JSON.stringify(counts || {})); }catch(e){} }
function dyseAlunoGetSeen(uid){ try{ return JSON.parse(localStorage.getItem(dyseAlunoSeenKey(uid)) || '{}') || {}; }catch(e){ return {}; } }

/* Quantos itens novos há por seção (contador atual − o que já foi visto).
   Primeira vez que o navegador vê a chave: 0 (não fica badge de "boas-vindas"). */
function dyseAlunoBadgeDeltas(uid){
  const counts = dyseAlunoGetCounts(uid);
  const seen = dyseAlunoGetSeen(uid);
  const out = {};
  DYSE_ALUNO_VIEWS.forEach(k => {
    const cur = counts[k] || 0;
    out[k] = seen[k] == null ? 0 : Math.max(0, cur - seen[k]);
  });
  return out;
}

/* Pinta os selinhos em qualquer sidebar: procura elementos com
   data-aluno-badge="atividades|reportcard|financeiro". */
function dyseAlunoRenderBadges(uid){
  const deltas = dyseAlunoBadgeDeltas(uid);
  document.querySelectorAll('[data-aluno-badge]').forEach(el => {
    const n = deltas[el.getAttribute('data-aluno-badge')] || 0;
    el.hidden = n === 0;
    el.textContent = n > 9 ? '9+' : String(n);
  });
}

/* ======================================================================
   ASAAS — conciliação de cobranças (ver supabase-schema.sql seção 20 e
   as funções serverless api/asaas-*.js). O navegador só LÊ os caches
   (asaas_cobrancas / asaas_assinaturas / aluno_asaas) via RLS; toda
   escrita e toda chamada ao Asaas passa pelas funções serverless.
   ====================================================================== */

/* POST numa função serverless autenticada com o token do Supabase.
   Devolve { data } em sucesso ou { error: { message } }. */
async function dyseApiPost(path, body){
  const session = await dyseSessaoParaServidor();
  if(!session) return { error: { message: 'Sessão expirada. Entre de novo.' } };
  let resp;
  try{
    resp = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session.access_token },
      body: JSON.stringify(body || {})
    });
  }catch(err){
    return { error: { message: 'Erro de conexão: ' + err.message } };
  }
  const result = await resp.json().catch(() => ({}));
  if(!resp.ok) return { error: { message: result.error || resp.statusText } };
  return { data: result };
}

async function dyseAsaasSync(){
  return dyseApiPost('/api/asaas', { action: 'sync' });
}
async function dyseAsaasLinkManual(alunoId, asaasCustomerId){
  return dyseApiPost('/api/asaas', { action: 'link', aluno_id: alunoId, asaas_customer_id: asaasCustomerId });
}
async function dyseAsaasCobrancaAvulsa(payload){
  return dyseApiPost('/api/asaas', { action: 'cobranca', ...payload });
}
async function dyseAsaasNotaFiscal(cobrancaId){
  return dyseApiPost('/api/asaas', { action: 'nota', cobranca_id: cobrancaId });
}

/* Leituras diretas (RLS). alunoId opcional filtra; sem ele, is_financeiro()
   vê tudo. */
async function dyseListAsaasCobrancas(alunoId){
  let q = sb.from('asaas_cobrancas').select('*').order('vencimento', { ascending: false });
  if(alunoId) q = q.eq('aluno_id', alunoId);
  const { data, error } = await q;
  return error ? [] : (data || []);
}
async function dyseListAsaasAssinaturas(){
  const { data, error } = await sb.from('asaas_assinaturas').select('*');
  return error ? [] : (data || []);
}
async function dyseListAlunoAsaas(){
  const { data, error } = await sb.from('aluno_asaas').select('*');
  return error ? [] : (data || []);
}
async function dyseGetAlunoAsaas(alunoId){
  const { data, error } = await sb.from('aluno_asaas').select('*').eq('aluno_id', alunoId).maybeSingle();
  return error ? null : data;
}
async function dyseUpsertAlunoAsaasCpf(alunoId, cpfCnpj){
  const digitos = String(cpfCnpj || '').replace(/\D+/g, '');
  const { error } = await sb.from('aluno_asaas').upsert(
    { aluno_id: alunoId, cpf_cnpj: digitos || null, atualizado_em: new Date().toISOString() },
    { onConflict: 'aluno_id' }
  );
  return { error };
}

/* Cobranças do próprio aluno logado (área do aluno). */
async function dyseListMinhasCobrancas(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb
    .from('asaas_cobrancas')
    .select('*')
    .eq('aluno_id', session.user.id)
    .order('vencimento', { ascending: false });
  return error ? [] : (data || []);
}

/* ---------- Substituição de professor num dia específico ----------
   Um professor cobre a aula de outro num dia. dyseGerarMensalidadesDoMes
   tira a fatia daquele dia (1 de N aulas do mês) do titular e passa pro
   substituto, na mesma taxa da modalidade do aluno. */
async function dyseListSubstituicoes(){
  const { data, error } = await sb.from('substituicoes_professor').select('*')
    .order('data_aula', { ascending: false });
  return error ? [] : (data || []);
}
async function dyseListSubstituicoesNoMes(mesStr, fimDoMesStr){
  const { data, error } = await sb.from('substituicoes_professor').select('*')
    .gte('data_aula', mesStr).lte('data_aula', fimDoMesStr);
  return error ? [] : (data || []);
}
/* tipo='substituicao' é por TURMA inteira (cobre a aula do titular pra
   turma toda — 1 linha por turma+dia). tipo='extra' é por ALUNO (só quem
   de fato recebeu a aula entra no rateio — 1 linha por aluno+dia, senão
   TODO aluno da turma seria creditado quando só 1 teve reposição). Por
   isso a chave de conflito muda com o tipo — ver seção 32 do schema
   (chave_conflito resolve isso em texto simples porque índice único
   parcial com predicado não é inferível pelo upsert do PostgREST). */
async function dyseCreateSubstituicao(turmaId, dataAula, professorSubstitutoId, observacao, tipo, aulasPrevistasOverride, alunoId){
  const session = await dyseGetSession();
  const isExtra = tipo === 'extra';
  const chaveConflito = isExtra ? ('aluno:' + alunoId + ':' + dataAula) : ('turma:' + turmaId + ':' + dataAula);
  const { data, error } = await sb.from('substituicoes_professor').upsert({
    turma_id: turmaId,
    data_aula: dataAula,
    professor_substituto_id: professorSubstitutoId,
    observacao: observacao || null,
    tipo: isExtra ? 'extra' : 'substituicao',
    aluno_id: isExtra ? (alunoId || null) : null,
    aulas_previstas_override: (isExtra && Number(aulasPrevistasOverride) > 0) ? Math.round(Number(aulasPrevistasOverride)) : null,
    chave_conflito: chaveConflito,
    criado_por: session ? session.user.id : null
  }, { onConflict: 'chave_conflito' }).select('*').maybeSingle();
  return { data, error };
}

/* Aulas PREVISTAS de uma turma num mês, pela grade semanal cadastrada
   (turma.dias_semana — 'dom'..'sab'), não pelas aulas já lançadas em
   chamada. Usada só pro rateio de aula EXTRA (ver seção 31 do schema):
   precisa de um número estável, que não infla conforme o mês avança nem
   é distorcido pela própria aula extra sendo contada como sessão.
   diasSemAula (opcional): Set de 'YYYY-MM-DD' de feriado/recesso do
   Calendário Letivo — esses dias não contam como aula prevista. */
function dyseAulasPrevistasNoMes(turma, mesStr, diasSemAula){
  const dias = (turma && turma.dias_semana) || [];
  if(!dias.length) return 0;
  const idx = { dom:0, seg:1, ter:2, qua:3, qui:4, sex:5, sab:6 };
  const alvo = new Set(dias.map(d => idx[d]).filter(n => n !== undefined));
  if(!alvo.size) return 0;
  const [ano, mes] = mesStr.split('-').map(Number);
  const ultimoDia = new Date(ano, mes, 0).getDate();
  let previstas = 0;
  for(let dia = 1; dia <= ultimoDia; dia++){
    const data = mesStr.slice(0, 7) + '-' + String(dia).padStart(2, '0');
    if(diasSemAula && diasSemAula.has(data)) continue;
    if(alvo.has(new Date(ano, mes - 1, dia).getDay())) previstas++;
  }
  return previstas;
}

/* Set de 'YYYY-MM-DD' marcados como feriado/recesso no Calendário Letivo
   do ano — dias sem aula pra qualquer conta de aulas do mês. */
async function dyseDiasSemAulaDoAno(ano){
  const dias = await dyseListCalendarioDias(Number(ano));
  return new Set(dias.filter(d => d.tipo === 'feriado' || d.tipo === 'recesso').map(d => String(d.data).slice(0, 10)));
}
async function dyseDeleteSubstituicao(id){
  const { error } = await sb.from('substituicoes_professor').delete().eq('id', id);
  return { error };
}

/* ---------- Mensalidades (razão mensal por aluno) ---------- */
async function dyseMesFechado(mes){
  const { data, error } = await sb.from('fechamentos_mensais').select('fechado_em').eq('mes_competencia', mes).maybeSingle();
  if(error || !data) return false;
  return !!data.fechado_em;
}

/* Gera/atualiza as mensalidades do mês a partir do histórico financeiro dos
   alunos e dos valores de modalidade vigentes naquele mês. Não faz nada se
   o mês já estiver fechado (preserva o congelamento). Gera para situação
   "ativo" e "pausado" (pausado = mensalidade atrasada, a cobrança continua).

   Quando mais de um período do histórico toca o mesmo mês (troca de
   professor no meio do mês), o valor é RATEADO entre os professores
   envolvidos por DATA, não por presença: cada professor recebe pela fração
   de aulas da turma (turma_sessoes) que caiu dentro da janela do período
   dele. A presença/falta do aluno NÃO influencia pagamento nenhum — aluno
   que ficou o mês todo e faltou um dia não gera desconto. Referência é a
   turma ATUAL do aluno (profiles.turma_id não é historizado); se um período
   não tem aula da turma atual na janela (troca de professor veio junto com
   troca de turma), cai nas aulas daquele professor em qualquer turma. Sem
   nenhuma aula registrada no mês, o período mais recente leva o mês inteiro
   — garante que a geração nunca fica vazia. */
/* Mês a partir do qual valem as regras de rateio de out/2026: datas de aula
   pela agenda da turma e chamada lançada por outro professor = aquela aula
   vai pra quem lançou. Meses antes disso seguem o cálculo antigo. */
const DYSE_REGRAS_RATEIO_DESDE = '2026-10-01';

async function dyseGerarMensalidadesDoMes(mes){
  if(await dyseMesFechado(mes)) return { skipped: true };

  const [historico, modalidades, valores, alunos, substituicoes, turmas] = await Promise.all([
    dyseListAlunoFinanceiroHistorico(),
    dyseListModalidades(),
    dyseListModalidadeValores(),
    dyseListProfilesByRole('student'),
    dyseListSubstituicoesNoMes(mes, dyseFimDoMes(mes)),
    dyseListTurmas()
  ]);

  const turmaById = {};
  turmas.forEach(t => { turmaById[t.id] = t; });

  // 'substituicao' continua por TURMA inteira (cobre a aula do titular pra
  // turma toda). 'extra' é por ALUNO (seção 32 do schema) — só quem de
  // fato recebeu a aula entra no rateio, não a turma toda.
  const subsPorTurma = {};
  const extrasPorAluno = {};
  substituicoes.forEach(x => {
    if(x.tipo === 'extra'){
      if(!x.aluno_id) return; // registro incompleto (legado) — ignora
      (extrasPorAluno[x.aluno_id] = extrasPorAluno[x.aluno_id] || []).push(x);
    } else {
      (subsPorTurma[x.turma_id] = subsPorTurma[x.turma_id] || []).push(x);
    }
  });

  const modalidadeById = {};
  modalidades.forEach(m => { modalidadeById[m.id] = m; });
  const valoresPorModalidade = {};
  valores.forEach(v => {
    (valoresPorModalidade[v.modalidade_id] = valoresPorModalidade[v.modalidade_id] || []).push(v);
  });
  const nomeAlunoById = {};
  const turmaIdPorAluno = {};
  alunos.forEach(a => {
    nomeAlunoById[a.id] = a.full_name || a.email || '';
    turmaIdPorAluno[a.id] = a.turma_id || null;
  });

  const fimDoMesStr = dyseFimDoMes(mes);

  function valorProfessorDoPeriodo(h){
    const modalidade = modalidadeById[h.modalidade_id];
    return (modalidade && modalidade.is_custom_value)
      ? Number(h.valor_professor_customizado || 0)
      : (dyseValorVigente(valoresPorModalidade[h.modalidade_id], mes) || 0);
  }

  /* Fração do valor cheio do professor quando o vínculo NÃO cobre o mês
     inteiro (aluno entrou ou saiu no meio do mês) — ex: aluna matriculada
     em 20/08 com só 2 aulas dadas na turma depois disso, de um total de 4
     no mês inteiro, paga 2/4 do valor cheio ao professor. Usa as aulas já
     registradas (turma_sessoes) da turma ATUAL do aluno como referência —
     sem chamada lançada ainda (mês futuro, ou chamada não feita), cai no
     valor cheio (mesmo fallback já usado no rateio de troca de professor,
     abaixo: garante que a geração nunca fica vazia por falta de presença). */
  async function fatorProporcionalPeriodo(h){
    const cobreMesInteiro = h.data_inicio <= mes && (!h.data_fim || h.data_fim >= fimDoMesStr);
    if(cobreMesInteiro) return 1;

    const turmaId = turmaIdPorAluno[h.aluno_id];
    const saiuNoMeioDoMes = !!h.data_fim && h.data_fim < fimDoMesStr;
    if(!turmaId && !saiuNoMeioDoMes) return 1;

    let datasAula;
    if(turmaId){
      datasAula = await datasDeAulaDaTurma(turmaId);
      if(!datasAula.length) return 1;
    } else {
      // Aluno SEM turma cujo vínculo fechou no meio do mês = cancelado/
      // encerrado (dyseAplicarSituacaoNoPerfil zera profiles.turma_id na
      // hora, e a turma não é historizada). Cair no valor cheio aqui pagava
      // o mês INTEIRO ao professor de quem rescindiu no começo do mês. A
      // turma de referência passa a ser a(s) em que o aluno apareceu na
      // chamada neste mês; sem nenhuma chamada com ele no mês, não houve
      // aula antes da saída — fator 0 (não gera pagamento). O total do mês
      // vem da agenda dessa turma (datasDeAulaDaTurma), não só das chamadas
      // já lançadas: cancelada em 04/11 com só a chamada de 03/11 lançada
      // dava 1/1 = mês cheio, em vez de 1 das 4 terças de novembro.
      const turmasDoAluno = await turmasComChamadaNoMes(h.aluno_id);
      if(!turmasDoAluno.size) return 0;
      datasAula = [...new Set((await Promise.all([...turmasDoAluno].map(datasDeAulaDaTurma))).flat())];
      if(!datasAula.length) return 0;
    }

    const inicioJanela = h.data_inicio > mes ? h.data_inicio : mes;
    const fimJanela = (h.data_fim && h.data_fim < fimDoMesStr) ? h.data_fim : fimDoMesStr;
    const dentroDaJanela = datasAula.filter(d => d >= inicioJanela && d <= fimJanela).length;
    return dentroDaJanela / datasAula.length;
  }

  // Agrupa TODOS os períodos elegíveis (ativo + dentro das parcelas
  // contratadas) que tocam o mês, por aluno — não só um "vencedor". Como
  // dyseListAlunoFinanceiroHistorico já ordena por data_inicio desc/id desc,
  // cada array de períodos já sai com o mais recente primeiro.
  const periodosPorAluno = {};
  historico.forEach(h => {
    if(h.data_inicio > fimDoMesStr) return;
    if(h.data_fim && h.data_fim < mes) return;
    if(dysePeriodoVazio(h)) return; // período sem nenhum dia (troca no mesmo dia)
    if(!dyseSituacaoGeraMensalidade(h.situacao)) return; // cancelado/encerrado param; pausado continua
    const ultimoMesPago = dyseUltimoMesPago(h);
    if(ultimoMesPago && mes > ultimoMesPago) return; // fora das parcelas contratadas
    (periodosPorAluno[h.aluno_id] = periodosPorAluno[h.aluno_id] || []).push(h);
  });

  // Cache por execução: sessões de aula do mês em QUALQUER turma — o rateio
  // precisa enxergar aulas fora da turma cadastrada no perfil da aluna,
  // porque a troca de professor no meio do mês pode vir acompanhada de
  // troca de turma também (cada professora dá aula pra ela numa turma
  // diferente, não necessariamente a mesma turma com professora nova).
  // Buscada uma única vez, sob demanda (só quando algum aluno realmente
  // precisa de rateio neste mês).
  let sessoesDoMesCache = null;
  async function sessoesDoMes(){
    if(sessoesDoMesCache === null) sessoesDoMesCache = await dyseListSessoesDoMes(mes, fimDoMesStr);
    return sessoesDoMesCache;
  }

  /* Datas de aula da turma no mês = agenda da turma (turmas.dias_semana) do
     mês inteiro, sem feriado/recesso do Calendário Letivo, + qualquer chamada
     lançada (reposição, aula dada em feriado). Regra da gestão: aluno que
     entra no meio/fim do mês paga ao professor o valor das aulas que tem a
     partir dali pelo dia da semana dele — não depende de a chamada já estar
     lançada (antes: aluna que começou 26/10 com chamadas só de 05 e 19/10
     ficava com R$ 0). Turma sem dia da semana cadastrado usa só as chamadas.
     O dia da agenda só entra em semana (seg-dom) SEM chamada lançada — aula
     da semana dada/lançada em outro dia (ex.: turma de terça com chamada na
     segunda) não vira 2 aulas na mesma semana. */
  // Regras de out/2026 (agenda da turma + "quem lançou a chamada recebe")
  // só valem dali em diante — mês anterior aberto (ex.: setembro, já pago)
  // recalcula igual era, sem mexer no que já foi pago.
  const regrasNovas = mes >= DYSE_REGRAS_RATEIO_DESDE;
  const DIA_SEMANA_IDX = { dom:0, seg:1, ter:2, qua:3, qui:4, sex:5, sab:6 };
  let diasSemAulaCache = null;
  async function diasSemAulaDoMes(){
    if(diasSemAulaCache === null) diasSemAulaCache = await dyseDiasSemAulaDoAno(mes.slice(0, 4));
    return diasSemAulaCache;
  }
  async function datasDeAulaDaTurma(turmaId){
    const datas = new Set((await sessoesDoMes()).filter(s => s.turma_id === turmaId).map(s => String(s.data).slice(0, 10)));
    const turma = turmaById[turmaId];
    const diasDaSemana = ((turma && turma.dias_semana) || []).map(d => DIA_SEMANA_IDX[d]).filter(n => n != null);
    if(regrasNovas && diasDaSemana.length){
      const semAula = await diasSemAulaDoMes();
      const [y, m] = mes.split('-').map(Number);
      // Segunda-feira da semana de uma data 'YYYY-MM-DD' (chave da semana).
      const semanaDe = data => {
        const [a, b, c] = data.split('-').map(Number);
        const dt = new Date(Date.UTC(a, b - 1, c));
        dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
        return dt.toISOString().slice(0, 10);
      };
      const semanasComChamada = new Set([...datas].map(semanaDe));
      const totalDias = Number(fimDoMesStr.slice(8, 10));
      for(let d = 1; d <= totalDias; d++){
        const data = mes.slice(0, 8) + String(d).padStart(2, '0');
        if(semAula.has(data) || semanasComChamada.has(semanaDe(data))) continue;
        if(diasDaSemana.includes(new Date(Date.UTC(y, m - 1, d)).getUTCDay())) datas.add(data);
      }
    }
    return [...datas];
  }

  // Turmas em que o aluno constou na chamada (sessao_presencas, presente ou
  // não) em alguma aula deste mês — único rastro da turma de quem já foi
  // tirado dela por cancelamento/encerramento.
  async function turmasComChamadaNoMes(alunoId){
    const { data } = await sb.from('sessao_presencas').select('sessao_id').eq('aluno_id', alunoId)
      .order('sessao_id', { ascending: false });
    const sessaoIds = new Set((data || []).map(p => p.sessao_id));
    return new Set((await sessoesDoMes()).filter(s => sessaoIds.has(s.id)).map(s => s.turma_id));
  }

  /* Substituição pontual (substituicoes_professor, tipo='substituicao'):
     um professor cobriu a aula de outro num dia, pra TURMA inteira. Tira
     1/N (N = dias de aula da turma no mês) da linha do titular e cria uma
     linha pro substituto, na mesma taxa da modalidade do aluno.
     Cost-neutral pra escola. Recebe as linhas-base do aluno (com
     "_periodo" anexado) e devolve as linhas finais, sem "_periodo".

     Registros tipo='extra' (aula A MAIS, fora da grade normal — ver seção
     32 do schema) são por ALUNO, não por turma: só quem de fato recebeu a
     aula entra no rateio (extrasPorAluno[alunoId], não subsPorTurma) —
     senão todo aluno da turma seria creditado quando só 1 teve reposição.
     NÃO entram na conta de N nem tiram nada do titular: somam à parte pro
     substituto, proporcional às aulas PREVISTAS no mês pra turma
     (dyseAulasPrevistasNoMes, pela grade semanal cadastrada — não pelas
     aulas já lançadas, que inflariam com a própria aula extra). Cada linha
     final carrega inclui_aula_extra pro relatório (Pagamentos) sinalizar. */
  async function aplicarSubstituicoesDoAluno(linhasDoAluno, alunoId){
    const semPeriodo = arr => arr.map(l => { const c = Object.assign({}, l); delete c._periodo; delete c._datas; c.inclui_aula_extra = false; return c; });
    const turmaId = turmaIdPorAluno[alunoId];
    const subsManuais = (turmaId && subsPorTurma[turmaId] ? subsPorTurma[turmaId] : []).filter(x => x.data_aula >= mes && x.data_aula <= fimDoMesStr);
    // Regra da gestão (out/2026): chamada lançada por OUTRO professor = ele
    // deu aquela aula e recebe por ela (mesma conta da substituição). A
    // chamada do próprio titular não move nada (cai no filtro de subsAqui).
    // Data que já tem substituição na aba Substituições fica com o registro
    // manual, pra não pagar a mesma aula duas vezes.
    let subsChamada = [];
    if(regrasNovas && turmaId){
      const datasManuais = new Set(subsManuais.map(x => String(x.data_aula).slice(0, 10)));
      subsChamada = (await sessoesDoMes())
        .filter(s => s.turma_id === turmaId && s.professor_id && !datasManuais.has(String(s.data).slice(0, 10)))
        .map(s => ({ data_aula: String(s.data).slice(0, 10), professor_substituto_id: s.professor_id, _chamada: true }));
    }
    // Data em que o próprio titular da linha também lançou chamada fica com ele.
    const chamadaDe = new Set(subsChamada.map(x => x.data_aula + '|' + x.professor_substituto_id));
    const subs = subsManuais.concat(subsChamada);
    const extras = (extrasPorAluno[alunoId] || []).filter(x => x.data_aula >= mes && x.data_aula <= fimDoMesStr);
    if(!subs.length && !extras.length) return semPeriodo(linhasDoAluno);

    let saida;
    let N = 0;
    if(subs.length){
      const datasAula = new Set(await datasDeAulaDaTurma(turmaId));
      subs.forEach(x => datasAula.add(String(x.data_aula).slice(0, 10)));
      N = datasAula.size;
    }

    if(!N){
      saida = semPeriodo(linhasDoAluno);
    } else {
      saida = [];
      linhasDoAluno.forEach(l => {
        const per = l._periodo || null;
        const janIni = (per && per.data_inicio > mes) ? per.data_inicio : mes;
        const janFim = (per && per.data_fim && per.data_fim < fimDoMesStr) ? per.data_fim : fimDoMesStr;
        const subsAqui = subs.filter(x => (x.professor_substituto_id || null) !== (l.professor_id || null)
          && x.data_aula >= janIni && x.data_aula <= janFim
          && !(x._chamada && chamadaDe.has(x.data_aula + '|' + l.professor_id))
          && (!l._datas || l._datas.includes(x.data_aula))) // troca de professor: só as aulas desta linha
          .filter((x, i, arr) => arr.findIndex(y => y.data_aula === x.data_aula) === i); // 1 aula por data
        const base = Object.assign({}, l); delete base._periodo; delete base._datas; base.inclui_aula_extra = false;
        if(!subsAqui.length){ saida.push(base); return; }

        const rateCheia = per ? valorProfessorDoPeriodo(per) : Number(l.valor_pago_professor || 0);
        const recebCentavos = Math.round(Number(l.valor_recebido || 0) * 100);
        const nMove = Math.min(subsAqui.length, N);
        const recebMovido = Math.round(recebCentavos * nMove / N);
        const pagoMovido = Math.round(rateCheia * nMove / N * 100) / 100;

        base.valor_recebido = Math.max(0, recebCentavos - recebMovido) / 100;
        base.valor_pago_professor = Math.max(0, Math.round((Number(l.valor_pago_professor || 0) - pagoMovido) * 100) / 100);
        if(base.valor_recebido > 0 || base.valor_pago_professor > 0) saida.push(base);

        const diasPorSub = {};
        subsAqui.forEach(x => { diasPorSub[x.professor_substituto_id] = (diasPorSub[x.professor_substituto_id] || 0) + 1; });
        Object.keys(diasPorSub).forEach(subId => {
          const dias = diasPorSub[subId];
          saida.push({
            aluno_id: alunoId, aluno_nome: l.aluno_nome, mes_competencia: mes,
            professor_id: subId, modalidade_id: l.modalidade_id,
            valor_recebido: Math.round(recebCentavos * dias / N) / 100,
            valor_pago_professor: Math.round(rateCheia * dias / N * 100) / 100,
            inclui_aula_extra: false,
            atualizado_em: new Date().toISOString()
          });
        });
      });
    }

    if(extras.length){
      // Prioridade: valor que a gestão confirmou/digitou no lançamento
      // (aulas_previstas_override — mesmo se a turma não tiver dias_semana
      // cadastrado). Sem override, cai pra grade semanal da turma; sem
      // grade também, último recurso é contar aulas já lançadas no mês.
      const overrideRow = extras.find(x => Number(x.aulas_previstas_override) > 0);
      let previstas = overrideRow ? Number(overrideRow.aulas_previstas_override)
        : dyseAulasPrevistasNoMes(turmaById[turmaId], mes, regrasNovas ? await diasSemAulaDoMes() : null);
      if(!previstas){
        const sessoesTurma = (await sessoesDoMes()).filter(s => s.turma_id === turmaId);
        previstas = new Set(sessoesTurma.map(s => s.data)).size || 1;
      }
      linhasDoAluno.forEach(l => {
        const per = l._periodo || null;
        const janIni = (per && per.data_inicio > mes) ? per.data_inicio : mes;
        const janFim = (per && per.data_fim && per.data_fim < fimDoMesStr) ? per.data_fim : fimDoMesStr;
        const extrasAqui = extras.filter(x => x.data_aula >= janIni && x.data_aula <= janFim);
        if(!extrasAqui.length) return;

        const rateCheia = per ? valorProfessorDoPeriodo(per) : Number(l.valor_pago_professor || 0);
        const diasPorSub = {};
        extrasAqui.forEach(x => { diasPorSub[x.professor_substituto_id] = (diasPorSub[x.professor_substituto_id] || 0) + 1; });
        Object.keys(diasPorSub).forEach(subId => {
          const dias = diasPorSub[subId];
          const valorExtra = Math.round(rateCheia * dias / previstas * 100) / 100;
          if(valorExtra <= 0) return;
          saida.push({
            aluno_id: alunoId, aluno_nome: l.aluno_nome, mes_competencia: mes,
            professor_id: subId, modalidade_id: l.modalidade_id,
            valor_recebido: 0, valor_pago_professor: valorExtra,
            inclui_aula_extra: true,
            atualizado_em: new Date().toISOString()
          });
        });
      });
    }

    // Junta linhas do mesmo professor (substituto que também é titular de outra fatia).
    const merged = {};
    saida.forEach(l => {
      const k = l.professor_id || '';
      if(!merged[k]){ merged[k] = Object.assign({}, l, { inclui_aula_extra: !!l.inclui_aula_extra }); return; }
      merged[k].valor_recebido = Math.round((merged[k].valor_recebido + l.valor_recebido) * 100) / 100;
      merged[k].valor_pago_professor = Math.round((merged[k].valor_pago_professor + l.valor_pago_professor) * 100) / 100;
      merged[k].inclui_aula_extra = merged[k].inclui_aula_extra || !!l.inclui_aula_extra;
    });
    return Object.values(merged);
  }

  const linhas = [];
  for(const alunoId of Object.keys(periodosPorAluno)){
    const periodos = periodosPorAluno[alunoId];
    const nomeAluno = nomeAlunoById[alunoId] || null;
    const linhasDoAluno = [];

    if(periodos.length === 1){
      const h = periodos[0];
      const fator = await fatorProporcionalPeriodo(h);
      // Sem turma e fator 0 = cancelou/encerrou antes de ter qualquer aula
      // no mês: não entra no mês (a limpeza de órfãs abaixo apaga a linha
      // já gerada, se houver).
      if(fator > 0 || turmaIdPorAluno[alunoId]) linhasDoAluno.push({
        aluno_id: alunoId, aluno_nome: nomeAluno, mes_competencia: mes,
        professor_id: h.professor_id, modalidade_id: h.modalidade_id,
        valor_recebido: Number(h.valor_mensal_aluno || 0),
        valor_pago_professor: Math.round(valorProfessorDoPeriodo(h) * fator * 100) / 100,
        atualizado_em: new Date().toISOString(),
        _periodo: h
      });
    } else {
      // Mais de um período tocando o mês (troca de professor no meio do mês).
      const vencedor = periodos[0]; // mais recente — fallback e referência de valor_mensal_aluno
      let contagemPorProfessor = new Map(); // professor_id(ou null) -> nº de aulas na janela
      const datasPorProfessor = new Map();  // professor_id(ou null) -> datas de aula que ficaram com ele

      {
        const sessoes = await sessoesDoMes();
        const turmaAtual = turmaIdPorAluno[alunoId];
        // Mesmas datas do aluno que entra no meio do mês: agenda da turma +
        // chamadas lançadas (datasDeAulaDaTurma). Sem turma (cancelado/
        // encerrado), regras novas usam a agenda da(s) turma(s) em que ele
        // constou na chamada do mês; meses antigos seguem só as chamadas.
        let datasRef;
        if(turmaAtual) datasRef = await datasDeAulaDaTurma(turmaAtual);
        else {
          const turmasDoAluno = regrasNovas ? await turmasComChamadaNoMes(alunoId) : new Set();
          datasRef = turmasDoAluno.size
            ? [...new Set((await Promise.all([...turmasDoAluno].map(datasDeAulaDaTurma))).flat())]
            : sessoes.map(s => String(s.data).slice(0, 10));
        }
        const janelaDe = h => [h.data_inicio > mes ? h.data_inicio : mes, (h.data_fim && h.data_fim < fimDoMesStr) ? h.data_fim : fimDoMesStr];
        // Regras novas: cada aula vai pra UM período só, o mais recente que
        // cobre a data (periodos[0] = mais recente). Vínculos sobrepostos —
        // ex.: antigo até 26/10 e novo desde 07/10 — contavam a mesma aula
        // pros dois e o mês passava de 100% (R$ 126,67 num mês de R$ 100).
        // Meses antigos seguem contando cada janela inteira, como era.
        const datasDoPeriodo = new Map();
        datasRef.forEach(d => {
          const h = regrasNovas
            ? periodos.find(p => { const [ini, fim] = janelaDe(p); return d >= ini && d <= fim; })
            : null;
          if(!h) return;
          (datasDoPeriodo.get(h) || datasDoPeriodo.set(h, []).get(h)).push(d);
          const k = h.professor_id || null;
          (datasPorProfessor.get(k) || datasPorProfessor.set(k, []).get(k)).push(d);
        });
        periodos.forEach(h => {
          const profId = h.professor_id || null;
          const [ini, fim] = janelaDe(h);
          const naJanela = s => s.data >= ini && s.data <= fim;
          const temAulaNaJanela = datasRef.some(d => d >= ini && d <= fim);
          let n = regrasNovas ? (datasDoPeriodo.get(h) || []).length : datasRef.filter(d => d >= ini && d <= fim).length;
          // Sem nenhuma aula da turma atual na janela (troca de turma junto
          // com a de professor): conta as chamadas do próprio professor.
          if(!n && !temAulaNaJanela) n = sessoes.filter(s => (s.professor_id || null) === profId && naJanela(s)).length;
          if(n) contagemPorProfessor.set(profId, (contagemPorProfessor.get(profId) || 0) + n);
        });
      }

      if(!contagemPorProfessor.size){
        // Nenhuma aula registrada no mês — o período mais recente leva o mês inteiro.
        linhasDoAluno.push({
          aluno_id: alunoId, aluno_nome: nomeAluno, mes_competencia: mes,
          professor_id: vencedor.professor_id, modalidade_id: vencedor.modalidade_id,
          valor_recebido: Number(vencedor.valor_mensal_aluno || 0),
          valor_pago_professor: valorProfessorDoPeriodo(vencedor),
          atualizado_em: new Date().toISOString(),
          _periodo: vencedor
        });
      } else {
        // Rateio proporcional às AULAS na janela de cada professor. valor_recebido
        // é uma "panela" única (o aluno paga UMA mensalidade) — divide em centavos
        // exatos, sobra pro último item. valor_pago_professor NÃO é panela: cada
        // professor tem sua taxa, multiplicada pela PRÓPRIA fração de aulas.
        const totalContagem = [...contagemPorProfessor.values()].reduce((s, n) => s + n, 0);
        const totalCentavos = Math.round(Number(vencedor.valor_mensal_aluno || 0) * 100);
        const entradas = [...contagemPorProfessor.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));

        let distribuidos = 0;
        entradas.forEach(([professorId, contagem], idx) => {
          const periodo = periodos.find(h => (h.professor_id || null) === professorId) || vencedor;
          const share = contagem / totalContagem;
          const isUltimo = idx === entradas.length - 1;
          const centavos = isUltimo ? (totalCentavos - distribuidos) : Math.round(totalCentavos * share);
          distribuidos += centavos;
          const valorRecebido = centavos / 100;
          const valorProfessor = Math.round(valorProfessorDoPeriodo(periodo) * share * 100) / 100;
          if(valorRecebido <= 0 && valorProfessor <= 0) return;
          linhasDoAluno.push({
            aluno_id: alunoId, aluno_nome: nomeAluno, mes_competencia: mes,
            professor_id: professorId, modalidade_id: periodo.modalidade_id,
            valor_recebido: valorRecebido, valor_pago_professor: valorProfessor,
            atualizado_em: new Date().toISOString(),
            _periodo: periodo,
            _datas: datasPorProfessor.get(professorId) || null
          });
        });
      }
    }

    linhas.push(...await aplicarSubstituicoesDoAluno(linhasDoAluno, alunoId));
  }

  // Apaga linhas "órfãs" — tanto aluno que SUMIU inteiramente do cálculo do
  // mês (situação deixou de ser "ativo", contrato cancelado, ou a "Data de
  // início com o professor" foi editada pra depois deste mês) quanto
  // professor sobrando de uma recontagem com menos professores que a
  // rodada anterior (ex: mês tinha 2 professores rateados, recontagem agora
  // só acha 1) — upsert sozinho nunca remove o que não está mais no
  // cálculo. Roda sempre (mesmo com linhas.length === 0, o caso extremo de
  // ninguém mais qualificar no mês) — depois de um bug real em que editar
  // o vínculo de um aluno pra começar num mês futuro deixava a mensalidade
  // antiga dele intacta pra sempre no mês anterior.
  const chavesVivas = new Set(linhas.map(l => l.aluno_id + '|' + (l.professor_id || '')));
  const existentes = await dyseListMensalidades(mes);
  const idsParaApagar = existentes.filter(m => !chavesVivas.has(m.aluno_id + '|' + (m.professor_id || ''))).map(m => m.id);
  if(idsParaApagar.length) await sb.from('mensalidades').delete().in('id', idsParaApagar);

  // Mesma limpeza, agora pros gastos automáticos (Flexge etc., identificados
  // por ter gasto_padrao_id preenchido — gasto lançado manualmente nunca
  // entra aqui): aluno que saiu do cálculo do mês não pode continuar com o
  // gasto automático de um mês em que ele nem é mais contabilizado.
  const alunoIdsUnicos = [...new Set(linhas.map(l => l.aluno_id))];
  const { data: gastosAutoExistentes } = await sb
    .from('gastos_personalizados')
    .select('id, aluno_id')
    .eq('mes_competencia', mes)
    .not('gasto_padrao_id', 'is', null);
  const gastosOrfaosIds = (gastosAutoExistentes || []).filter(g => !alunoIdsUnicos.includes(g.aluno_id)).map(g => g.id);
  if(gastosOrfaosIds.length) await sb.from('gastos_personalizados').delete().in('id', gastosOrfaosIds);

  if(!linhas.length) return { count: 0 };

  const { error } = await sb.from('mensalidades').upsert(linhas, { onConflict: 'aluno_id,mes_competencia,professor_id' });

  // Materializa os gastos padrão (ex: Flexge) como um gasto normal por aluno
  // ativo neste mês — upsert por (aluno, mês, gasto_padrao_id) garante que
  // rodar de novo não duplica, e gastos lançados manualmente (gasto_padrao_id
  // nulo) nunca são tocados aqui.
  const gastosPadrao = (await dyseListGastosPadrao()).filter(g => g.ativo);
  if(gastosPadrao.length){
    const gastosLinhas = [];
    alunoIdsUnicos.forEach(alunoId => {
      gastosPadrao.forEach(gp => {
        gastosLinhas.push({
          aluno_id: alunoId,
          mes_competencia: mes,
          descricao: gp.descricao,
          tipo: gp.tipo,
          forma_calculo: gp.forma_calculo,
          valor: gp.valor,
          gasto_padrao_id: gp.id
        });
      });
    });
    await sb.from('gastos_personalizados').upsert(gastosLinhas, { onConflict: 'aluno_id,mes_competencia,gasto_padrao_id' });
  }

  return { count: linhas.length, error };
}

/* Sem "mes", traz todos os meses (a RLS já restringe o professor às
   próprias linhas — esta função serve tanto a gestão quanto o professor). */
async function dyseListMensalidades(mes){
  let query = sb.from('mensalidades').select('*');
  if(mes) query = query.eq('mes_competencia', mes);
  const { data, error } = await query;
  return error ? [] : data;
}

/* Mensalidades do professor logado, explicitamente filtradas por
   professor_id (além da RLS, por clareza e defesa em profundidade). */
async function dyseListMyMensalidades(mes){
  const session = await dyseGetSession();
  if(!session) return [];
  let query = sb.from('mensalidades').select('*').eq('professor_id', session.user.id);
  if(mes) query = query.eq('mes_competencia', mes);
  const { data, error } = await query.order('mes_competencia', { ascending: false });
  return error ? [] : data;
}

/* Gera "qtd" meses de competência (YYYY-MM-01) sequenciais a partir de
   "mes" (inclusive). */
function dyseProximosMeses(mes, qtd){
  const meses = [];
  let atual = mes;
  for(let i = 0; i < qtd; i++){
    meses.push(atual);
    const [y, m] = atual.split('-').map(Number);
    const proxMesNum = m === 12 ? 1 : m + 1;
    const proxAno = m === 12 ? y + 1 : y;
    atual = proxAno + '-' + String(proxMesNum).padStart(2,'0') + '-01';
  }
  return meses;
}

/* Previsão (SEM gravar nada em "mensalidades") do que o professor logado
   deve receber por aluno em cada um de "qtdMeses" meses a partir de
   "mesInicial" (inclusive) — usada pra listar vários meses futuros de uma
   vez (ex: "Previsão dos próximos meses" no painel da professora), sem
   repetir as 4 consultas abaixo pra cada mês like dysePreverFinanceiroProfessor
   fazia sendo chamada mês a mês (o que ficava lento ao trocar o seletor
   repetidas vezes). Um mês só é gerado oficialmente (mensalidades de
   verdade) quando a gestão abre Pagamentos/Relatório pra ele em
   gestao.html — até lá, um mês futuro com parcelas contratadas aparece
   vazio pro professor.

   Só usa dados que o próprio professor já enxerga via RLS (seu próprio
   histórico financeiro) — não sabe se algum desses meses vai ser rateado
   com outro professor (isso depende de presença lançada, calculada só na
   geração oficial em dyseGerarMensalidadesDoMes), então é só uma
   estimativa: o valor final pode sair diferente. */
/* Ajusta uma PREVISÃO do professor (não gravada) descontando a fatia dos
   dias em que ele foi substituído (substituicoes_professor) — só o lado da
   PERDA. O ganho de quem substituiu aparece nas mensalidades REAIS assim que
   a gestão gera o mês (dyseGerarMensalidadesDoMes). Nunca quebra a previsão:
   qualquer erro devolve as linhas como estavam. Mesma conta k/N do rateio
   oficial (N = datas de aula distintas da turma no mês). */
async function dyseAjustarPrevisaoPorSubstituicoes(linhas, turmaIdPorAluno){
  try{
    const session = await dyseGetSession();
    const meuId = session ? session.user.id : null;
    if(!meuId || !linhas || !linhas.length) return linhas || [];

    // tipo='extra' nunca desconta do titular (ver seção 31/32 do schema) —
    // só tipo='substituicao' entra nessa conta de perda da previsão.
    const subs = (await dyseListSubstituicoes()).filter(x => x.tipo !== 'extra'); // RLS: turmas do professor + onde substituiu
    if(!subs.length) return linhas;
    const subsPorTurma = {};
    subs.forEach(x => { (subsPorTurma[x.turma_id] = subsPorTurma[x.turma_id] || []).push(x); });

    const precisaN = new Set();
    linhas.forEach(l => {
      const t = turmaIdPorAluno[l.aluno_id];
      if(t && subsPorTurma[t] && (l.professor_id || null) === meuId) precisaN.add(t + '|' + l.mes_competencia);
    });
    if(!precisaN.size) return linhas;

    const NPor = {};
    for(const chave of precisaN){
      const [turmaId, mes] = chave.split('|');
      const fim = dyseFimDoMes(mes);
      let datas;
      try{ datas = new Set((await dyseListSessoesTurma(turmaId, mes)).map(s => s.data)); }
      catch(e){ datas = new Set(); }
      (subsPorTurma[turmaId] || []).forEach(x => { if(x.data_aula >= mes && x.data_aula <= fim) datas.add(x.data_aula); });
      NPor[chave] = datas.size;
    }

    return linhas.map(l => {
      const turmaId = turmaIdPorAluno[l.aluno_id];
      if(!turmaId || !subsPorTurma[turmaId] || (l.professor_id || null) !== meuId) return l;
      const fim = dyseFimDoMes(l.mes_competencia);
      const k = subsPorTurma[turmaId].filter(x =>
        x.data_aula >= l.mes_competencia && x.data_aula <= fim
        && (x.professor_substituto_id || null) !== meuId
      ).length;
      if(!k) return l;
      const N = NPor[turmaId + '|' + l.mes_competencia] || 0;
      if(!N) return l;
      const f = Math.max(0, 1 - Math.min(k, N) / N);
      return Object.assign({}, l, {
        valor_recebido: Math.round(Number(l.valor_recebido || 0) * f * 100) / 100,
        valor_pago_professor: Math.round(Number(l.valor_pago_professor || 0) * f * 100) / 100
      });
    });
  }catch(e){
    console.warn('previsão: falha ao aplicar substituições', e);
    return linhas || [];
  }
}

async function dysePreverFinanceiroProfessorMeses(mesInicial, qtdMeses){
  const session = await dyseGetSession();
  if(!session) return [];

  const [historico, modalidades, valores, alunos] = await Promise.all([
    dyseListAlunoFinanceiroHistorico(), // RLS já restringe ao próprio professor
    dyseListModalidades(),
    dyseListModalidadeValores(),
    dyseListProfilesByRole('student')
  ]);

  const meuHistorico = historico.filter(h => (h.professor_id || null) === session.user.id); // defesa em profundidade, RLS já filtra
  const modalidadeById = {};
  modalidades.forEach(m => { modalidadeById[m.id] = m; });
  const valoresPorModalidade = {};
  valores.forEach(v => { (valoresPorModalidade[v.modalidade_id] = valoresPorModalidade[v.modalidade_id] || []).push(v); });
  const nomeAlunoById = {};
  const turmaIdPorAluno = {};
  alunos.forEach(a => { nomeAlunoById[a.id] = a.full_name || a.email || ''; turmaIdPorAluno[a.id] = a.turma_id || null; });

  const porMes = dyseProximosMeses(mesInicial, qtdMeses).map(mes => {
    const fimDoMesStr = dyseFimDoMes(mes);
    const porAluno = {};
    meuHistorico.forEach(h => {
      if(!dyseSituacaoGeraMensalidade(h.situacao)) return;
      if(h.data_inicio > fimDoMesStr) return;
      if(h.data_fim && h.data_fim < mes) return;
      if(dysePeriodoVazio(h)) return;
      const ultimoMesPago = dyseUltimoMesPago(h);
      if(ultimoMesPago && mes > ultimoMesPago) return;
      const atual = porAluno[h.aluno_id];
      const ganha = !atual || h.data_inicio > atual.data_inicio || (h.data_inicio === atual.data_inicio && h.id > atual.id);
      if(ganha) porAluno[h.aluno_id] = h;
    });

    const linhas = Object.values(porAluno).map(h => {
      const modalidade = modalidadeById[h.modalidade_id];
      const valorProfessor = (modalidade && modalidade.is_custom_value)
        ? Number(h.valor_professor_customizado || 0)
        : (dyseValorVigente(valoresPorModalidade[h.modalidade_id], mes) || 0);
      return {
        aluno_id: h.aluno_id,
        aluno_nome: nomeAlunoById[h.aluno_id] || null,
        mes_competencia: mes,
        professor_id: h.professor_id,
        modalidade_id: h.modalidade_id,
        valor_recebido: Number(h.valor_mensal_aluno || 0),
        valor_pago_professor: valorProfessor
      };
    });
    return { mes, linhas };
  });

  const ajustadas = await dyseAjustarPrevisaoPorSubstituicoes(
    porMes.reduce((acc, x) => acc.concat(x.linhas), []),
    turmaIdPorAluno
  );
  const porChave = {};
  ajustadas.forEach(l => { porChave[l.aluno_id + '|' + l.mes_competencia] = l; });
  return porMes.map(x => ({
    mes: x.mes,
    linhas: x.linhas.map(l => porChave[l.aluno_id + '|' + l.mes_competencia] || l)
  }));
}

/* Previsão de UM mês só — mantida por conveniência pra quem só precisa de
   um mês (ex: o mês selecionado no painel), delega pra
   dysePreverFinanceiroProfessorMeses. */
async function dysePreverFinanceiroProfessor(mes){
  const [resultado] = await dysePreverFinanceiroProfessorMeses(mes, 1);
  return resultado ? resultado.linhas : [];
}

/* Mesma ideia de dysePreverFinanceiroProfessor, mas pra TODOS os meses que
   os vínculos do professor tocam (não só um mês pedido) — alimenta
   "Histórico de meses anteriores" em professora.html, que antes só
   mostrava os meses em que a gestão já tinha aberto Pagamentos/Relatório
   (dyseGerarMensalidadesDoMes gerando a linha real em "mensalidades") e
   deixava buracos nos meses que ninguém tinha visitado ainda. O teto de
   cada vínculo é o que vier primeiro entre: mês atual, fim do período
   (data_fim) e a última parcela contratada (quantidade_parcelas). Sem
   rateio entre professores aqui — sem chamada lançada não dá pra prever
   divisão, então (igual dysePreverFinanceiroProfessor) cada mês fica só
   com o período mais recente que o toca. */
async function dyseListMinhaPrevisaoHistoricoFinanceiro(){
  const session = await dyseGetSession();
  if(!session) return [];

  const [historico, modalidades, valores, alunos] = await Promise.all([
    dyseListAlunoFinanceiroHistorico(), // RLS já restringe ao próprio professor
    dyseListModalidades(),
    dyseListModalidadeValores(),
    dyseListProfilesByRole('student')
  ]);

  const meusPeriodos = historico.filter(h => (h.professor_id || null) === session.user.id && dyseSituacaoGeraMensalidade(h.situacao));
  if(!meusPeriodos.length) return [];

  const modalidadeById = {};
  modalidades.forEach(m => { modalidadeById[m.id] = m; });
  const valoresPorModalidade = {};
  valores.forEach(v => { (valoresPorModalidade[v.modalidade_id] = valoresPorModalidade[v.modalidade_id] || []).push(v); });
  const nomeAlunoById = {};
  const turmaIdPorAluno = {};
  alunos.forEach(a => { nomeAlunoById[a.id] = a.full_name || a.email || ''; turmaIdPorAluno[a.id] = a.turma_id || null; });

  function mesSeguinte(mes){
    const [y, m] = mes.split('-').map(Number);
    const mm = m === 12 ? 1 : m + 1;
    const yy = m === 12 ? y + 1 : y;
    return yy + '-' + String(mm).padStart(2, '0') + '-01';
  }

  const hoje = dyseMesCompetencia();
  const mesesSet = new Set();
  meusPeriodos.forEach(h => {
    const inicioMes = h.data_inicio.slice(0, 7) + '-01';
    const ultimoMesPago = dyseUltimoMesPago(h);
    const fimMes = h.data_fim ? (h.data_fim.slice(0, 7) + '-01') : null;
    // Teto do período: se tem parcelas contratadas, mostra o prazo INTEIRO
    // (inclusive meses futuros ainda não vividos — "6 parcelas" precisa
    // aparecer como 6 meses pra professora, não só os que já passaram).
    // Um período encerrado (data_fim) nunca passa do mês em que foi
    // fechado, mesmo que ainda sobrasse parcela. Sem parcela E sem
    // data_fim (prazo indefinido) não dá pra saber quantos meses futuros
    // existem, então fica só até o mês atual.
    let teto = fimMes || ultimoMesPago || hoje;
    if(fimMes && ultimoMesPago && ultimoMesPago < fimMes) teto = ultimoMesPago;
    for(let cursor = inicioMes; cursor <= teto; cursor = mesSeguinte(cursor)) mesesSet.add(cursor);
  });

  const linhas = [];
  mesesSet.forEach(mes => {
    const fimDoMesStr = dyseFimDoMes(mes);
    const porAluno = {};
    meusPeriodos.forEach(h => {
      if(h.data_inicio > fimDoMesStr) return;
      if(h.data_fim && h.data_fim < mes) return;
      if(dysePeriodoVazio(h)) return;
      const ultimoMesPago = dyseUltimoMesPago(h);
      if(ultimoMesPago && mes > ultimoMesPago) return;
      const atual = porAluno[h.aluno_id];
      const ganha = !atual || h.data_inicio > atual.data_inicio || (h.data_inicio === atual.data_inicio && h.id > atual.id);
      if(ganha) porAluno[h.aluno_id] = h;
    });
    Object.values(porAluno).forEach(h => {
      const modalidade = modalidadeById[h.modalidade_id];
      const valorProfessor = (modalidade && modalidade.is_custom_value)
        ? Number(h.valor_professor_customizado || 0)
        : (dyseValorVigente(valoresPorModalidade[h.modalidade_id], mes) || 0);
      linhas.push({
        aluno_id: h.aluno_id,
        aluno_nome: nomeAlunoById[h.aluno_id] || null,
        mes_competencia: mes,
        professor_id: h.professor_id,
        modalidade_id: h.modalidade_id,
        valor_recebido: Number(h.valor_mensal_aluno || 0),
        valor_pago_professor: valorProfessor
      });
    });
  });
  return dyseAjustarPrevisaoPorSubstituicoes(linhas, turmaIdPorAluno);
}

/* ======================================================================
   PRESENÇA (CHAMADA) — sessões de aula por turma+data+professor e
   presença por aluno dentro de cada sessão. Alimenta o rateio de
   mensalidade em dyseGerarMensalidadesDoMes quando o vínculo financeiro
   do aluno troca de professor no meio do mês.
   ====================================================================== */

/* Sessões de uma turma dentro de um mês de competência (mesma janela
   usada em todo o financeiro: do início do mês até dyseFimDoMes). */
async function dyseListSessoesTurma(turmaId, mes){
  const { data, error } = await sb
    .from('turma_sessoes')
    .select('*')
    .eq('turma_id', turmaId)
    .gte('data', mes)
    .lte('data', dyseFimDoMes(mes))
    .order('data', { ascending: false });
  return error ? [] : data;
}

/* Sessões de aula dentro de um mês, em QUALQUER turma — usada pelo rateio
   (dyseGerarMensalidadesDoMes) pra achar as aulas de cada professora
   entitulada mesmo quando ela dá aula pra este aluno numa turma diferente
   da cadastrada no perfil dele. "fimDoMesStr" já vem calculado de quem
   chama, pra não recalcular por aluno dentro do mesmo laço. */
async function dyseListSessoesDoMes(mes, fimDoMesStr){
  const { data, error } = await sb
    .from('turma_sessoes')
    .select('*')
    .gte('data', mes)
    .lte('data', fimDoMesStr);
  return error ? [] : data;
}

/* Cria/atualiza a sessão de uma data pra turma, sempre em nome da
   professora logada. onConflict inclui professor_id: reabrir a mesma
   data só atualiza a própria sessão, nunca a de outra professora que
   também deu aula pra essa turma no mesmo dia. */
async function dyseUpsertSessaoTurma(turmaId, data, observacao){
  const session = await dyseGetSession();
  if(!session) return { error: { message: 'Sessão expirada.' } };
  const { data: row, error } = await sb
    .from('turma_sessoes')
    .upsert({
      turma_id: turmaId,
      professor_id: session.user.id,
      data: data || dyseHoje(),
      observacao: observacao || null,
      criado_por: session.user.id,
      atualizado_em: new Date().toISOString()
    }, { onConflict: 'turma_id,data,professor_id' })
    .select('*')
    .maybeSingle();
  return { data: row, error };
}

/* Desfaz uma chamada já registrada (exclui a sessão de aula). As
   presenças lançadas nela caem junto (sessao_presencas.sessao_id
   referencia turma_sessoes com "on delete cascade"). Usado quando a
   professora marcou a chamada errada (turma/data trocada, aula que não
   rolou, etc.) e precisa registrar de novo do zero. */
async function dyseExcluirSessaoTurma(sessaoId){
  const { error } = await sb.from('turma_sessoes').delete().eq('id', sessaoId);
  return { error };
}

/* Presenças já lançadas numa sessão (pra pré-marcar o checklist ao
   reabrir uma data já registrada). */
/* Modalidade atual de cada aluno ({ id: 'vip' | 'grupo' | ... }) — a chamada
   usa pra mostrar "vai assistir gravada" (grupo) ou "remarcou" (VIP). */
async function dyseModalidadeAlunos(ids){
  if(!ids || !ids.length) return {};
  const { data, error } = await sb.rpc('modalidade_alunos', { p_ids: ids });
  const mapa = {};
  if(!error) (data || []).forEach(r => { mapa[r.aluno_id] = r.modalidade; });
  return mapa;
}

async function dyseListPresencasSessao(sessaoId){
  const { data, error } = await sb.from('sessao_presencas').select('*').eq('sessao_id', sessaoId);
  return error ? [] : data;
}

/* Grava a chamada inteira de uma sessão de uma vez.
   "presencas" = [{ aluno_id, presente }, ...] — um item por aluno
   matriculado na turma no momento da chamada. */
async function dyseUpsertPresencas(sessaoId, presencas){
  // status: presente | falta | justificada | gravada | remarcou (seção 40.2).
  // "presente" é mantido igual a (status = 'presente') pelo banco.
  const linhas = (presencas || []).map(p => {
    const status = p.status || (p.presente ? 'presente' : 'falta');
    return { sessao_id: sessaoId, aluno_id: p.aluno_id, status: status, presente: status === 'presente' };
  });
  if(!linhas.length) return { error: null };
  const { error } = await sb.from('sessao_presencas').upsert(linhas, { onConflict: 'sessao_id,aluno_id' });
  return { error };
}

/* ======================================================================
   MÓDULO ACADÊMICO — Registro de Classe e histórico do aluno.
   Escalável por nível: nenhuma função aqui é específica de A1 ou de 44
   aulas — isso vem de niveis.total_aulas/eixos_avaliacao, cadastrado no
   banco (ver schema.sql seção 12).
   ====================================================================== */

/* ---------- Níveis e aulas do nível ---------- */
/* Um "nível" (A1, A2...) é uma matéria com currículo — reconhecida por ter
   "total_aulas" preenchido (matérias comuns, tipo TOEFL, ficam com isso
   nulo). Vincular/desvincular uma turma a um nível é o mesmo
   dyseSetTurmaMateria(turmaId, slug, enabled) já usado em "Matérias
   liberadas" — não existe uma função separada pra isso. */
async function dyseListNiveis(){
  const { data, error } = await sb.from('materias').select('*').not('total_aulas', 'is', null).order('name', { ascending: true });
  return error ? [] : data;
}

/* "incluirInativas" (default false) — telas de USO (professora escolhendo
   aula pra registrar classe, aluno vendo Material, catálogo de cursos) só
   devem oferecer aulas ativas. Telas de HISTÓRICO (Report Card, histórico
   acadêmico do aluno) precisam ver TODAS, mesmo desativadas depois — senão
   um registro_classe antigo perde a referência de número/tópico da aula. */
/* Aulas de um nível: a lista quase não muda e era a consulta mais chamada do
   banco (várias telas pedem a mesma lista). Guarda por 2 minutos na página e
   limpa sempre que a gestão cria, edita, ativa/desativa ou apaga uma aula. */
const DYSE_CACHE_NIVEL_AULAS = {};
function dyseLimparCacheNivelAulas(){ Object.keys(DYSE_CACHE_NIVEL_AULAS).forEach(k => delete DYSE_CACHE_NIVEL_AULAS[k]); }
async function dyseListNivelAulas(materiaSlug, incluirInativas){
  if(!materiaSlug) return [];
  const chave = materiaSlug + '|' + (incluirInativas ? 1 : 0);
  const c = DYSE_CACHE_NIVEL_AULAS[chave];
  if(c && Date.now() - c.em < 120000) return (await c.p).slice();   // cópia: quem chama pode ordenar/filtrar
  const p = (async () => {
    let query = sb.from('nivel_aulas').select('*').eq('materia_slug', materiaSlug).order('numero', { ascending: true });
    if(!incluirInativas) query = query.eq('ativo', true);
    const { data, error } = await query;
    if(error){ delete DYSE_CACHE_NIVEL_AULAS[chave]; return []; }
    return data;
  })();
  DYSE_CACHE_NIVEL_AULAS[chave] = { em: Date.now(), p };
  return (await p).slice();
}

/* Link do material BASE (Google Slides/Drive) de uma aula do nível — o
   "modelo". Só admin (RLS de nivel_aulas já restringe update a is_admin()). */
async function dyseUpdateNivelAulaMaterial(nivelAulaId, url){
  const { error } = await sb.from('nivel_aulas').update({ material_url: (url || '').trim() || null }).eq('id', nivelAulaId);
  dyseLimparCacheNivelAulas();
  return { error };
}

/* Material POR TURMA (turma_aula_material) — a cópia daquela turma daquela
   aula, com as anotações da turma. Override do material base. Escrita pela
   gestão ou pelo professor da turma; aluno só lê a da própria turma. Uma
   linha por (turma, aula). "ativo" (seção 30) é a visibilidade da aula pro
   aluno DAQUELA turma: null = "ainda não decidido" (dyseAulaAtivaPadrao usa
   o padrão — as aulas originais do nível vêm ativas, o que for adicionado
   depois vem desativado); true/false = decisão explícita do professor. */
async function dyseListTurmaAulaMaterial(turmaId){
  if(!turmaId) return [];
  // select('*'): inclui ministrada_em (material extra, seção 37) sem quebrar
  // se a coluna ainda não existir no banco.
  const { data, error } = await sb
    .from('turma_aula_material')
    .select('*')
    .eq('turma_id', turmaId);
  return error ? [] : data;
}

/* Material extra (materias.sem_registro): não tem Registro de Classe, então
   o professor marca o item como "aula ministrada" pra turma — é isso que faz
   a barra de progresso do aluno andar. data = 'YYYY-MM-DD' ou null (desmarca).
   Upsert só com ministrada_em: não mexe no link nem no "ativo" da linha. */
async function dyseSetTurmaAulaMinistrada(turmaId, nivelAulaId, data){
  const session = await dyseGetSession();
  const { error } = await sb.from('turma_aula_material').upsert({
    turma_id: turmaId,
    nivel_aula_id: nivelAulaId,
    ministrada_em: data || null,
    atualizado_por: session ? session.user.id : null,
    atualizado_em: new Date().toISOString()
  }, { onConflict: 'turma_id,nivel_aula_id' });
  return { error };
}

/* numero <= total_aulas do nível: aula "original" do currículo — é esse o
   padrão quando "ativo" ainda é null (true pras 44 aulas de sempre, false
   pra qualquer aula que a gestão adicionar depois; essa só fica visível
   quando o professor ligar o interruptor pra cada turma). */
/* "semRegistro" (material extra, ver dyseCreateMaterialExtraMateria): todo
   item já nasce visível — não existe "aula original x adicionada depois". */
function dyseAulaAtivaPadrao(aulaNumero, totalAulasNivel, semRegistro){
  if(semRegistro) return true;
  return !!totalAulasNivel && aulaNumero <= totalAulasNivel;
}

/* "ativo" nunca entra neste upsert de propósito — numa linha nova ele fica
   null (padrão calculado por número da aula, ver acima); numa linha
   existente ele não é tocado (não está no SET do upsert). */
async function dyseSetTurmaAulaMaterial(turmaId, nivelAulaId, url){
  const session = await dyseGetSession();
  const link = (url || '').trim();
  const { error } = await sb.from('turma_aula_material').upsert({
    turma_id: turmaId,
    nivel_aula_id: nivelAulaId,
    material_url: link || null,
    atualizado_por: session ? session.user.id : null,
    atualizado_em: new Date().toISOString()
  }, { onConflict: 'turma_id,nivel_aula_id' });
  return { error };
}

/* Liga/desliga a visibilidade de uma aula pros alunos de uma turma
   específica — não mexe no material_url (upsert só troca "ativo"). */
async function dyseSetAulaAtivaTurma(turmaId, nivelAulaId, ativo){
  const session = await dyseGetSession();
  const { error } = await sb.from('turma_aula_material').upsert({
    turma_id: turmaId,
    nivel_aula_id: nivelAulaId,
    ativo: !!ativo,
    atualizado_por: session ? session.user.id : null,
    atualizado_em: new Date().toISOString()
  }, { onConflict: 'turma_id,nivel_aula_id' });
  return { error };
}

/* Versão em lote do de cima ("ativar/desativar todas" de um nível) — um
   único upsert em vez de uma requisição por aula. */
async function dyseSetAulasAtivasTurma(turmaId, nivelAulaIds, ativo){
  if(!nivelAulaIds || !nivelAulaIds.length) return { error: null };
  const session = await dyseGetSession();
  const agora = new Date().toISOString();
  const { error } = await sb.from('turma_aula_material').upsert(nivelAulaIds.map(id => ({
    turma_id: turmaId,
    nivel_aula_id: id,
    ativo: !!ativo,
    atualizado_por: session ? session.user.id : null,
    atualizado_em: agora
  })), { onConflict: 'turma_id,nivel_aula_id' });
  return { error };
}

/* ---------- [Gestão] ativar/desativar e excluir uma aula ----------
   Desativar tira a aula das telas de uso (ver dyseListNivelAulas) sem
   apagar nada. Excluir é bloqueado pelo próprio Postgres se já existir
   registro_classe pra essa aula (nivel_aula_id ... on delete restrict) —
   nesse caso "error" vem preenchido e a tela deve orientar a desativar
   em vez de excluir. */
async function dyseSetNivelAulaAtivo(nivelAulaId, ativo){
  const { error } = await sb.from('nivel_aulas').update({ ativo: !!ativo }).eq('id', nivelAulaId);
  dyseLimparCacheNivelAulas();
  return { error };
}

async function dyseDeleteNivelAula(nivelAulaId){
  const { error } = await sb.from('nivel_aulas').delete().eq('id', nivelAulaId);
  dyseLimparCacheNivelAulas();
  return { error };
}

/* ---------- Registro de Classe (Bloco B — por aluno) ---------- */

/* Histórico completo de um aluno, em qualquer turma/professor — a RLS
   (teacher_can_see_turma pela turma ATUAL do aluno) já garante que só
   quem pode ver o aluno agora enxerga isso, mesmo registros antigos
   feitos por outro professor/turma. */
async function dyseListRegistrosClasse(alunoId){
  const { data, error } = await sb.from('registros_classe').select('*')
    .eq('aluno_id', alunoId)
    .order('nivel_aula_id', { ascending: true })
    .order('data_aula', { ascending: true });
  return error ? [] : data;
}

/* IDs das aulas de uma matéria já registradas pela professora pro aluno logado.
   Usa a função "security definer" minhas_aulas_registradas (seção 14.1) — o aluno
   nunca lê registros_classe (anotação interna), só descobre QUAIS aulas foram dadas. */
async function dyseMinhasAulasRegistradas(materiaSlug){
  const { data, error } = await sb.rpc("minhas_aulas_registradas", { check_materia_slug: materiaSlug });
  return error ? [] : (data || []).map(r => r.nivel_aula_id);
}

/* Registros de uma LISTA de alunos numa aula específica — usado pra
   pré-preencher a tela de registro de uma turma inteira de uma vez.
   "dataAula" opcional (YYYY-MM-DD): só as linhas daquele dia. */
async function dyseListRegistrosClasseDaAula(alunoIds, nivelAulaId, dataAula){
  if(!alunoIds || !alunoIds.length) return [];
  let q = sb.from('registros_classe').select('*')
    .eq('nivel_aula_id', nivelAulaId)
    .in('aluno_id', alunoIds);
  if(dataAula) q = q.eq('data_aula', dataAula);
  const { data, error } = await q;
  return error ? [] : data;
}

/* "avaliacoes" = { "Tarefa Final": "sim"|"parcial"|"nao"|"nao_participou", ... },
   chaves = niveis.eixos_avaliacao do nível daquela aula. "dataAula"
   (YYYY-MM-DD) é a identidade do registro — cada data é uma linha própria,
   com sua avaliação e sua observação. Trocar a data e salvar cria um
   registro novo, não sobrescreve o da data anterior. */
async function dyseUpsertRegistroClasse(alunoId, nivelAulaId, dataAula, campos){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;
  const linha = {
    aluno_id: alunoId,
    nivel_aula_id: nivelAulaId,
    turma_id: campos.turma_id || null,
    professor_id: userId,
    data_aula: dataAula || dyseHoje(),
    avaliacoes: campos.avaliacoes || {},
    observacoes: campos.observacoes || null,
    criado_por: userId,
    atualizado_por: userId,
    atualizado_em: new Date().toISOString()
  };
  // null = a aula anterior não teve homework (não entra na conta do Report Card).
  if(campos.homework !== undefined) linha.homework = campos.homework === null ? null : !!campos.homework;
  const gravar = l => sb.from('registros_classe')
    .upsert(l, { onConflict: 'aluno_id,nivel_aula_id,data_aula' })
    .select('*')
    .maybeSingle();
  let { data, error } = await gravar(linha);
  // Banco ainda sem a coluna homework: salva o resto do registro em vez de falhar.
  if(error && 'homework' in linha && /homework/i.test(error.message || '')){
    console.error('registros_classe.homework', error);
    delete linha.homework;
    ({ data, error } = await gravar(linha));
  }
  return { data, error };
}

/* Homework (tarefa de casa): no registro de cada dia a professora marca se o
   aluno fez a tarefa passada na aula anterior; desmarcado = não fez. Só conta o
   dia em que o aluno estava presente e que tem uma aula ANTERIOR registrada (no
   1º registro do aluno ainda não havia tarefa). Registros de antes do campo
   existir (homework null) ficam fora. Duas aulas na mesma data = um dia só. */
function dyseResumoHomework(registrosDoPeriodo, todosRegistrosDoAluno){
  const datas = (todosRegistrosDoAluno || []).map(r => String(r.data_aula || '').slice(0, 10)).filter(Boolean).sort();
  const primeira = datas[0] || '';
  const porData = {};
  (registrosDoPeriodo || []).forEach(r => {
    const d = String(r.data_aula || '').slice(0, 10);
    if(!d || d <= primeira || r.homework == null) return;
    const presente = r.homework === true || Object.values(r.avaliacoes || {}).some(v => v && v !== 'nao_participou');
    if(!presente) return;
    porData[d] = !!porData[d] || r.homework === true;
  });
  const dias = Object.keys(porData).sort();
  const feitas = dias.filter(d => porData[d]).length;
  return {
    verificadas: dias.length,
    feitas,
    percentual: dias.length ? Math.round((feitas / dias.length) * 1000) / 10 : null,
    nao_feitas_datas: dias.filter(d => !porData[d])
  };
}

/* Linha do homework no Report Card (modal da professora e da gestão). */
function dyseHomeworkLinhaHtml(hw, classe){
  if(!hw) return '';
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  if(!hw.verificadas) return '<p class="' + esc(classe || '') + '"><b>Homework:</b> nenhuma tarefa verificada no período.</p>';
  return '<p class="' + esc(classe || '') + '"><b>Homework:</b> fez ' + hw.feitas + ' de ' + hw.verificadas + ' tarefas verificadas (' + hw.percentual + '%)' +
    (hw.nao_feitas_datas && hw.nao_feitas_datas.length ? ' · não fez em ' + hw.nao_feitas_datas.map(d => d.split('-').reverse().join('/')).join(', ') : '') + '</p>';
}

/* Apaga um registro de uma data de uma aula de uma turma (linhas dos alunos
   daquela data + planner daquela data) — usado pelo botão "Remover".
   Aluno que trocou de turma fica com linha gravada com outro turma_id e NÃO
   é apagado aqui (conservador — não mexe no histórico de outra turma). */
async function dyseDeleteRegistroClasseDia(turmaId, nivelAulaId, dataAula){
  const d1 = await sb.from('registros_classe').delete()
    .eq('turma_id', turmaId).eq('nivel_aula_id', nivelAulaId).eq('data_aula', dataAula);
  const d2 = await sb.from('registro_classe_sessao').delete()
    .eq('turma_id', turmaId).eq('nivel_aula_id', nivelAulaId).eq('data_aula', dataAula);
  return { error: d1.error || d2.error || null };
}

/* Apaga o registro de UM aluno só (ex: lançamento de teste/engano num
   aluno específico) — ao contrário de dyseDeleteRegistroClasseDia acima,
   não mexe nos registros dos outros alunos da turma naquele dia. Usada
   pela gestão no histórico acadêmico do aluno. */
async function dyseDeleteRegistroClasseAluno(alunoId, nivelAulaId, dataAula){
  const { error } = await sb.from('registros_classe').delete()
    .eq('aluno_id', alunoId).eq('nivel_aula_id', nivelAulaId).eq('data_aula', dataAula);
  return { error };
}

/* ---------- Planner da sessão (Bloco C — por turma+aula+data) ---------- */
/* Todas as datas (planner) de uma aula de uma turma, ordenadas por data. */
async function dyseListRegistroClasseSessoes(turmaId, nivelAulaId){
  const { data, error } = await sb
    .from('registro_classe_sessao')
    .select('*')
    .eq('turma_id', turmaId)
    .eq('nivel_aula_id', nivelAulaId)
    .order('data_aula', { ascending: true });
  return error ? [] : data;
}

async function dyseUpsertRegistroClasseSessao(turmaId, nivelAulaId, dataAula, campos){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;
  const { data, error } = await sb
    .from('registro_classe_sessao')
    .upsert({
      turma_id: turmaId,
      nivel_aula_id: nivelAulaId,
      data_aula: dataAula || dyseHoje(),
      pontos_a_retomar: campos.pontos_a_retomar || null,
      ajuste_de_ritmo: campos.ajuste_de_ritmo || null,
      alerta_report_card: !!campos.alerta_report_card,
      alerta_report_card_motivo: campos.alerta_report_card_motivo || null,
      homework_passado: !!campos.homework_passado,
      criado_por: userId,
      atualizado_em: new Date().toISOString()
    }, { onConflict: 'turma_id,nivel_aula_id,data_aula' })
    .select('*')
    .maybeSingle();
  return { data, error };
}

/* Última aula da turma ANTES de dataAula (qualquer aula do nível): diz se a
   professora passou homework nela. null = não há aula anterior registrada. */
async function dyseAulaAnteriorDaTurma(turmaId, dataAula){
  if(!turmaId || !dataAula) return null;
  const { data, error } = await sb.from('registro_classe_sessao')
    .select('data_aula, homework_passado')
    .eq('turma_id', turmaId).lt('data_aula', dataAula)
    .order('data_aula', { ascending: false }).limit(1);
  if(error){ console.error('dyseAulaAnteriorDaTurma', error); return null; }
  return (data && data[0]) || null;
}

async function dyseListRegistroClasseSessoesPorPares(turmaIds, nivelAulaIds){
  if(!turmaIds.length || !nivelAulaIds.length) return [];
  const { data, error } = await sb
    .from('registro_classe_sessao')
    .select('*')
    .in('turma_id', turmaIds)
    .in('nivel_aula_id', nivelAulaIds);
  return error ? [] : data;
}

/* ======================================================================
   REPORT CARD — geração a partir do Registro de Classe acumulado, com
   fluxo de aprovação em 3 etapas (rascunho → liberado_professor →
   liberado_aluno). O aluno nunca vê rascunho; o professor só vê depois
   de liberado (RLS, schema seção 13). Escalável: os checkpoints de
   revisão e a aula de apresentação final são detectados pelo TÓPICO da
   aula (padrão "revisão"/"apresentação final"), não por número fixo —
   funciona pra qualquer nível/syllabus futuro sem mudar código.
   ====================================================================== */
const DYSE_LIMIAR_PP = 0.7; // >=70% "sim" entre as amostras do eixo -> sugere PP
const DYSE_LIMIAR_R = 0.35; // <=35% "sim" -> sugere R; entre os dois -> P

/* Sugestão PP/P/R a partir de uma lista de avaliações ('sim'|'parcial'|'nao',
   já sem "nao_participou") de um único eixo. Nunca inventa: sem amostra,
   retorna null. */
function dyseSugerirPPR(valores){
  if(!valores.length) return null;
  const sim = valores.filter(v => v === 'sim').length;
  const proporcaoSim = sim / valores.length;
  const nivel = proporcaoSim >= DYSE_LIMIAR_PP ? 'PP' : (proporcaoSim <= DYSE_LIMIAR_R ? 'R' : 'P');
  return { nivel, amostras: valores.length };
}

function dyseMapAvaliacaoParaPPR(valor){
  return { sim: 'PP', parcial: 'P', nao: 'R' }[valor] || null;
}

/* Campo "Nota/Resultado Forms" do Report Card (gestão e professor): nota
   digitada ou "Não fez". O valor continua salvo em nota_forms como texto. */
const DYSE_FORMS_NAO_FEZ = 'Não fez';

function dyseCampoNotaForms(indice, valor){
  const naoFez = valor === DYSE_FORMS_NAO_FEZ;
  const texto = String(valor || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return '<div style="display:flex; flex-direction:column; gap:6px; min-width:150px;">' +
    '<input type="text" data-rc-rev-nota="' + indice + '" value="' + texto + '" placeholder="[Preenchimento necessário]"' + (naoFez ? ' readonly' : '') + ' style="width:100%; box-sizing:border-box;' + (naoFez ? ' opacity:.65;' : '') + '">' +
    '<label style="display:inline-flex; align-items:center; gap:6px; font-size:.8rem; font-weight:600; cursor:pointer; margin:0;">' +
      '<input type="checkbox" onchange="dyseAlternarNaoFezForms(this)" style="width:16px; height:16px; margin:0; flex:none;"' + (naoFez ? ' checked' : '') + '> Não fez' +
    '</label></div>';
}

function dyseAlternarNaoFezForms(checkbox){
  const input = checkbox.closest('div').querySelector('[data-rc-rev-nota]');
  if(checkbox.checked){
    input.dataset.notaAnterior = input.value;
    input.value = DYSE_FORMS_NAO_FEZ;
  }else{
    input.value = input.dataset.notaAnterior || '';
  }
  input.readOnly = checkbox.checked;
  input.style.opacity = checkbox.checked ? '.65' : '';
}

/* Caixas de texto do Report Card crescem junto com o conteúdo, sem barra de
   rolagem interna. Guarda a rolagem do modal, que poderia pular ao medir. */
function dyseExpandirTextarea(el){
  if(!el.scrollHeight) return; // modal ainda fechado: não há o que medir
  let rolagem = el.parentElement;
  while(rolagem && rolagem.scrollHeight <= rolagem.clientHeight) rolagem = rolagem.parentElement;
  const topo = rolagem ? rolagem.scrollTop : 0;
  el.style.height = 'auto';
  el.style.height = (el.scrollHeight + el.offsetHeight - el.clientHeight) + 'px';
  if(rolagem) rolagem.scrollTop = topo;
}

function dyseAtivarTextareasExpansiveis(containerId){
  const box = document.getElementById(containerId);
  if(!box) return;
  const campos = box.querySelectorAll('textarea');
  campos.forEach(el => {
    el.style.boxSizing = 'border-box';
    el.style.overflowY = 'hidden';
    el.style.resize = 'none';
    el.addEventListener('input', () => dyseExpandirTextarea(el));
  });
  // Espera o modal abrir pra medir a altura real do texto.
  requestAnimationFrame(() => campos.forEach(el => dyseExpandirTextarea(el)));
}

window.addEventListener('resize', () => {
  document.querySelectorAll('#reportCardModalBody textarea').forEach(el => dyseExpandirTextarea(el));
});

/* Gera (ou regenera, enquanto ainda em rascunho) o Report Card de um
   aluno num intervalo de aulas de uma matéria/nível. Recusa sobrescrever
   um Report Card que já saiu de rascunho — depois de liberado, os
   campos são editados direto (dyseUpdateReportCard), nunca regerados por
   cima, pra não apagar revisão já feita. */
async function dyseGerarReportCard(alunoId, materiaSlug, semestre, aulaInicio, aulaFim){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;

  const { data: existente } = await sb
    .from('report_cards').select('id, status')
    .eq('aluno_id', alunoId).eq('materia_slug', materiaSlug).eq('semestre', semestre)
    .maybeSingle();
  if(existente && existente.status !== 'rascunho'){
    return { error: { message: 'Este Report Card já foi liberado — edite os campos direto em vez de gerar de novo, pra não perder revisão já feita.' } };
  }

  const [todasAulas, todosRegistros, alunos, materias] = await Promise.all([
    dyseListNivelAulas(materiaSlug, true), // true: relatório histórico precisa das aulas mesmo se desativadas depois
    dyseListRegistrosClasse(alunoId),
    dyseListProfilesByRole('student'),
    dyseListMaterias()
  ]);

  const aulaPorId = {}; todasAulas.forEach(a => { aulaPorId[a.id] = a; });
  const aulasDoIntervalo = todasAulas.filter(a => a.numero >= aulaInicio && a.numero <= aulaFim);
  const registrosDoIntervalo = todosRegistros.filter(r => {
    const aula = aulaPorId[r.nivel_aula_id];
    return aula && aula.numero >= aulaInicio && aula.numero <= aulaFim;
  });
  // Uma aula pode ter mais de um registro (um por data) — agrupa por número
  // da aula, cada grupo ordenado por data_aula.
  const registrosPorNumero = {};
  registrosDoIntervalo.forEach(r => {
    const aula = aulaPorId[r.nivel_aula_id]; if(!aula) return;
    (registrosPorNumero[aula.numero] = registrosPorNumero[aula.numero] || []).push(r);
  });
  Object.values(registrosPorNumero).forEach(arr => arr.sort((a, b) => String(a.data_aula || '').localeCompare(String(b.data_aula || ''))));
  // Último valor não-vazio de um eixo entre as datas de uma aula (a data mais
  // recente pesa mais) — pros campos que só cabem um valor por aula.
  const ultimoValorEixo = (rows, eixo) => {
    for(let i = (rows || []).length - 1; i >= 0; i--){
      const v = (rows[i].avaliacoes || {})[eixo];
      if(v && v !== 'nao_participou') return v;
    }
    return null;
  };

  // Frequência: presente = tem registro E pelo menos um eixo diferente de
  // "não participou" em ALGUM dia. Aula sem registro nenhum não conta como
  // ausência — vira um aviso separado (pode só não ter sido lançada ainda).
  // Aula dada em vários dias continua contando como UMA aula prevista.
  let presentes = 0, semRegistro = 0;
  aulasDoIntervalo.forEach(a => {
    const rows = registrosPorNumero[a.numero];
    if(!rows || !rows.length){ semRegistro++; return; }
    const participou = rows.some(r => Object.values(r.avaliacoes || {}).some(v => v !== 'nao_participou'));
    if(participou) presentes++;
  });
  const previstas = aulasDoIntervalo.length;
  const percentual = previstas ? Math.round((presentes / previstas) * 1000) / 10 : 0;
  const frequencia = { aulas_previstas: previstas, aulas_presentes: presentes, percentual, criterio_atingido: percentual >= 75, aulas_sem_registro: semRegistro };

  // Avaliação por eixo — uma sugestão por eixo configurado na matéria/nível.
  // CADA DATA de aula é uma amostra (o usuário quer que dia ruim + dia bom
  // entrem os dois na conta) — por isso itera registrosDoIntervalo direto.
  const materiaAtual = materias.find(m => m.slug === materiaSlug);
  const eixosNivel = (materiaAtual && materiaAtual.eixos_avaliacao) || [];
  const avaliacaoEixos = {};
  eixosNivel.forEach(eixo => {
    const valores = registrosDoIntervalo.map(r => (r.avaliacoes || {})[eixo]).filter(v => v && v !== 'nao_participou');
    const sugestao = dyseSugerirPPR(valores);
    avaliacaoEixos[eixo] = { nivel: sugestao ? sugestao.nivel : null, amostras: sugestao ? sugestao.amostras : 0, observacoes: '' };
  });

  // Revisões-teste: aulas de revisão dentro do intervalo. Nota do Forms não
  // tem fonte de dado — fica pendente; "fluência oral" é sugerida a partir
  // do eixo "Tarefa Final" daquela aula (último dia).
  const checkpoints = aulasDoIntervalo.filter(a => /revis[ãa]o/i.test(a.topico));
  const revisoesTeste = checkpoints.map(a => {
    const tarefaFinal = ultimoValorEixo(registrosPorNumero[a.numero], 'Tarefa Final');
    return {
      aula_numero: a.numero,
      aula_topico: a.topico,
      nota_forms: null,
      fluencia_oral: tarefaFinal ? dyseMapAvaliacaoParaPPR(tarefaFinal) : null
    };
  });

  // Apresentação Final — só se a aula correspondente estiver no intervalo.
  const aulaFinal = aulasDoIntervalo.find(a => /apresenta[çc][ãa]o final/i.test(a.topico));
  let apresentacaoFinal = null;
  if(aulaFinal){
    const tarefaFinal = ultimoValorEixo(registrosPorNumero[aulaFinal.numero], 'Tarefa Final');
    apresentacaoFinal = {
      aula_numero: aulaFinal.numero,
      eixos: {
        'Cumprimento da Tarefa': { nivel: tarefaFinal ? dyseMapAvaliacaoParaPPR(tarefaFinal) : null, observacoes: '' },
        'Gramática do Nível': { nivel: null, observacoes: '' },
        'Fluência e Pronúncia': { nivel: null, observacoes: '' },
        'Interação': { nivel: null, observacoes: '' },
        'Vocabulário do Nível': { nivel: null, observacoes: '' }
      },
      resultado: null
    };
  }

  // Alertas do Planner (Bloco C) do período — referência pro professor
  // escrever os blocos F/G/H, igual a nota metodológica do modelo pede.
  // Usa o turma_id GRAVADO em cada registro (retrato de onde o aluno
  // estava naquela aula específica), não a turma atual.
  const turmaIds = [...new Set(registrosDoIntervalo.map(r => r.turma_id).filter(Boolean))];
  const nivelAulaIds = registrosDoIntervalo.map(r => r.nivel_aula_id);
  const paresValidos = new Set(registrosDoIntervalo.filter(r => r.turma_id).map(r => r.turma_id + '|' + r.nivel_aula_id));
  const sessoesCandidatas = await dyseListRegistroClasseSessoesPorPares(turmaIds, nivelAulaIds);
  const alertasPlanner = sessoesCandidatas
    .filter(s => s.alerta_report_card && paresValidos.has(s.turma_id + '|' + s.nivel_aula_id))
    .map(s => {
      const aula = aulaPorId[s.nivel_aula_id];
      return { aula_numero: aula ? aula.numero : null, aula_topico: aula ? aula.topico : null, data: s.data_aula ? String(s.data_aula).slice(0, 10) : null, motivo: s.alerta_report_card_motivo || null };
    })
    .sort((a, b) => (a.aula_numero || 0) - (b.aula_numero || 0) || String(a.data || '').localeCompare(String(b.data || '')));

  const dados = {
    frequencia,
    homework: dyseResumoHomework(registrosDoIntervalo, todosRegistros),
    avaliacao_eixos: avaliacaoEixos,
    revisoes_teste: revisoesTeste,
    apresentacao_final: apresentacaoFinal,
    alertas_planner: alertasPlanner,
    pontos_fortes: '',
    pontos_desenvolvimento: '',
    consideracoes_professor: '',
    encaminhamento: { tipo: null, motivo: '' }
  };

  const aluno = alunos.find(a => a.id === alunoId);
  // professor_id do report card = o do registro mais recente do período
  // (por número da aula, depois por data).
  const ultimoRegistro = registrosDoIntervalo.slice().sort((a, b) => {
    const na = (aulaPorId[a.nivel_aula_id] || {}).numero || 0;
    const nb = (aulaPorId[b.nivel_aula_id] || {}).numero || 0;
    return na - nb || String(a.data_aula || '').localeCompare(String(b.data_aula || ''));
  }).pop();

  const { data, error } = await sb
    .from('report_cards')
    .upsert({
      aluno_id: alunoId,
      materia_slug: materiaSlug,
      semestre,
      aula_inicio: aulaInicio,
      aula_fim: aulaFim,
      status: 'rascunho',
      dados,
      turma_id: (aluno && aluno.turma_id) || null,
      professor_id: ultimoRegistro ? ultimoRegistro.professor_id : null,
      gerado_por: userId,
      gerado_em: new Date().toISOString(),
      atualizado_em: new Date().toISOString()
    }, { onConflict: 'aluno_id,materia_slug,semestre' })
    .select('*')
    .maybeSingle();
  return { data, error };
}

/* Quantos Report Cards aguardam a revisão DESTE professor. Filtra pelas
   turmas dele porque quem também é gestão enxerga os de todas as turmas. */
async function dyseContarReportCardsParaRevisar(){
  const session = await dyseGetSession();
  if(!session) return 0;
  const turmas = (await dyseListMyTurmas()).map(v => v.turma_id);
  if(!turmas.length) return 0;
  const { data: cards } = await sb.from('report_cards').select('aluno_id').eq('status', 'liberado_professor');
  if(!cards || !cards.length) return 0;
  const { data: alunos } = await sb.from('profiles').select('id')
    .in('id', [...new Set(cards.map(c => c.aluno_id))])
    .in('turma_id', turmas);
  const meusAlunos = new Set((alunos || []).map(a => a.id));
  return cards.filter(c => meusAlunos.has(c.aluno_id)).length;
}

async function dyseListReportCards(alunoId){
  let query = sb.from('report_cards').select('*');
  if(alunoId) query = query.eq('aluno_id', alunoId);
  const { data, error } = await query.order('semestre', { ascending: true });
  return error ? [] : data;
}

/* Gera a análise de desenvolvimento do aluno por IA (função serverless
   /api/report-card-ia → Claude) e grava em dados.analise_ia do Report Card.
   Na 1ª geração também pré-preenche pontos fortes / de desenvolvimento /
   considerações se ainda estiverem vazios (o professor edita depois). */
async function dyseGerarAnaliseReportCardIA(reportCard){
  const session = await dyseSessaoParaServidor();
  if(!session) return { error: { message: 'Sessão expirada.' } };
  let resp;
  try{
    resp = await fetch('/api/report-card-ia', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session.access_token },
      body: JSON.stringify({
        aluno_id: reportCard.aluno_id,
        materia_slug: reportCard.materia_slug,
        semestre: reportCard.semestre,
        aula_inicio: reportCard.aula_inicio,
        aula_fim: reportCard.aula_fim
      })
    });
  }catch(err){
    return { error: { message: 'Erro de conexão com a função de IA: ' + err.message } };
  }
  const result = await resp.json().catch(() => ({}));
  if(!resp.ok) return { error: { message: result.error || resp.statusText } };

  const dados = JSON.parse(JSON.stringify(reportCard.dados || {}));
  dados.analise_ia = result.analise;
  // Blocos F/G também vêm da IA (o professor edita depois). "Refazer análise"
  // regenera tudo — quem já ajustou à mão não deve clicar em refazer.
  dados.pontos_fortes = result.analise.pontos_fortes || '';
  dados.pontos_desenvolvimento = result.analise.pontos_desenvolvimento || '';
  dados.consideracoes_professor = result.analise.recomendacoes || '';

  return dyseUpdateReportCard(reportCard.id, dados);
}

async function dyseUpdateReportCard(id, dados){
  const { data, error } = await sb
    .from('report_cards')
    .update({ dados, atualizado_em: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .maybeSingle();
  return { data, error };
}

async function dyseLiberarReportCardProfessor(id){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;
  const { data, error } = await sb
    .from('report_cards')
    .update({ status: 'liberado_professor', liberado_professor_por: userId, liberado_professor_em: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .maybeSingle();
  return { data, error };
}

/* Marca quem/quando revisou, sem mudar o status — "Liberar para Aluno" é
   uma ação separada e explícita (dyseLiberarReportCardAluno). */
async function dyseMarcarReportCardRevisado(id){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;
  const { error } = await sb
    .from('report_cards')
    .update({ revisado_por: userId, revisado_em: new Date().toISOString() })
    .eq('id', id);
  return { error };
}

async function dyseLiberarReportCardAluno(id){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;
  const { data, error } = await sb
    .from('report_cards')
    .update({ status: 'liberado_aluno', liberado_aluno_por: userId, liberado_aluno_em: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .maybeSingle();
  return { data, error };
}

/* Exclui um Report Card de vez (só gestão — RLS "admins gerenciam todos os
   report cards"). Usado pra limpar um Report Card gerado por engano; o
   Registro de Classe que o originou não é tocado. */
async function dyseExcluirReportCard(id){
  const { error } = await sb.from('report_cards').delete().eq('id', id);
  return { error };
}

/* ---------- Gastos personalizados (por aluno + mês) ---------- */
async function dyseListGastos(alunoId, mes){
  let query = sb.from('gastos_personalizados').select('*');
  if(alunoId) query = query.eq('aluno_id', alunoId);
  if(mes) query = query.eq('mes_competencia', mes);
  const { data, error } = await query.order('criado_em', { ascending: false });
  return error ? [] : data;
}

/* ---------- Gastos padrão (aplicados automaticamente a TODOS os alunos ativos, todo mês) ---------- */
async function dyseListGastosPadrao(){
  const { data, error } = await sb.from('gastos_padrao').select('*').order('descricao', { ascending: true });
  return error ? [] : data;
}

/* Valor efetivo de um gasto: se percentual, calcula em cima do valor
   recebido do aluno naquele mês (nunca fica armazenado, sempre ao vivo). */
function dyseValorGasto(gasto, valorRecebidoAluno){
  if(gasto.forma_calculo === 'percentual') return Number(valorRecebidoAluno || 0) * (Number(gasto.valor) / 100);
  return Number(gasto.valor);
}

/* Lucro líquido = valor recebido − valor pago ao professor − gastos (fixos + percentuais). */
function dyseLucroMensalidade(mensalidade, gastosDoAluno){
  const gastos = (gastosDoAluno || []).reduce((soma, g) => soma + dyseValorGasto(g, mensalidade.valor_recebido), 0);
  const lucro = Number(mensalidade.valor_recebido) - Number(mensalidade.valor_pago_professor) - gastos;
  return { gastos, lucro };
}

/* Lucro de um aluno num mês, dividido entre as mensalidades do mês (pode
   haver mais de uma linha quando o vínculo trocou de professor no meio
   do mês — rateio por presença). Gastos (fixos e percentuais) são
   cobrados UMA VEZ por aluno, sobre a SOMA de "valor_recebido" das linhas
   do mês, e distribuídos entre elas proporcionalmente à participação de
   cada uma na soma — nunca duplicados por linha. Com uma linha só (o
   caso comum), o resultado bate exatamente com o de dyseLucroMensalidade. */
function dyseLucroPorAluno(mensalidadesDoAluno, gastosDoAluno){
  const linhas = mensalidadesDoAluno || [];
  const somaRecebido = linhas.reduce((s, m) => s + Number(m.valor_recebido || 0), 0);
  const totalGastos = (gastosDoAluno || []).reduce((s, g) => s + dyseValorGasto(g, somaRecebido), 0);
  const porMensalidadeId = {};
  linhas.forEach(m => {
    const share = somaRecebido > 0 ? Number(m.valor_recebido || 0) / somaRecebido : (linhas.length ? 1 / linhas.length : 0);
    const gastos = totalGastos * share;
    const lucro = Number(m.valor_recebido || 0) - Number(m.valor_pago_professor || 0) - gastos;
    porMensalidadeId[m.id] = { gastos, lucro };
  });
  const lucroTotal = linhas.reduce((s, m) => s + porMensalidadeId[m.id].lucro, 0);
  return { totalGastos, lucroTotal, porMensalidadeId };
}

/* ---------- Pagamentos aos professores (por professor + mês) ---------- */
async function dyseListPagamentosProfessores(mes){
  let query = sb.from('pagamentos_professores').select('*');
  if(mes) query = query.eq('mes_competencia', mes);
  const { data, error } = await query;
  return error ? [] : data;
}

async function dyseListMyPagamentos(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb
    .from('pagamentos_professores')
    .select('*')
    .eq('professor_id', session.user.id)
    .order('mes_competencia', { ascending: false });
  return error ? [] : data;
}

/* Histórico (todas as parcelas) e descontos do professor logado — pra somar o
   "Total pago" real e mostrar "A pagar = previsto − descontos" no painel dele. */
async function dyseListMyPagamentoHistorico(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb
    .from('pagamentos_professores_historico')
    .select('*')
    .eq('professor_id', session.user.id);
  return error ? [] : data;
}
async function dyseListMyDescontos(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb
    .from('descontos_professor')
    .select('*')
    .eq('professor_id', session.user.id);
  return error ? [] : data;
}

async function dyseRegistrarPagamentoProfessor(professorId, mes, campos){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;
  const { data, error } = await sb
    .from('pagamentos_professores')
    .upsert({
      professor_id: professorId,
      mes_competencia: mes,
      status: campos.status,
      valor_pago: campos.valor_pago ?? null,
      data_pagamento: campos.data_pagamento || null,
      observacoes: campos.observacoes || null,
      atualizado_por: userId,
      atualizado_em: new Date().toISOString()
    }, { onConflict: 'professor_id,mes_competencia' })
    .select('*')
    .maybeSingle();
  if(error) return { data, error };

  // Log somente-inserção de cada "Salvar pagamento" — a linha acima é só o
  // estado atual (sobrescrita a cada save); esta guarda o histórico de
  // pagamentos feitos em parcelas dentro do mesmo mês.
  await sb.from('pagamentos_professores_historico').insert({
    professor_id: professorId,
    mes_competencia: mes,
    status: campos.status,
    valor_pago: campos.valor_pago ?? null,
    data_pagamento: campos.data_pagamento || null,
    observacoes: campos.observacoes || null,
    registrado_por: userId
  });

  return { data, error };
}

async function dyseListPagamentoProfessorHistorico(professorId, mes){
  const { data, error } = await sb
    .from('pagamentos_professores_historico')
    .select('*')
    .eq('professor_id', professorId)
    .eq('mes_competencia', mes)
    .order('registrado_em', { ascending: false });
  return error ? [] : data;
}

/* Remove uma parcela registrada por engano (ex.: "Salvar pagamento" clicado 2x)
   e realinha a linha de estado do mês com a parcela mais recente que sobrou —
   ou apaga a linha (volta a "Pendente") se não sobrou nenhuma. */
async function dyseDeletePagamentoProfessorHistorico(id, professorId, mes){
  const { error } = await sb.from('pagamentos_professores_historico').delete().eq('id', id);
  if(error) return { error };
  const restantes = await dyseListPagamentoProfessorHistorico(professorId, mes); // mais recente primeiro
  if(!restantes.length){
    const { error: e2 } = await sb.from('pagamentos_professores').delete()
      .eq('professor_id', professorId).eq('mes_competencia', mes);
    return { error: e2 };
  }
  const ultima = restantes[0];
  const session = await dyseGetSession();
  const { error: e3 } = await sb.from('pagamentos_professores').upsert({
    professor_id: professorId,
    mes_competencia: mes,
    status: ultima.status,
    valor_pago: ultima.valor_pago,
    data_pagamento: ultima.data_pagamento,
    observacoes: ultima.observacoes,
    atualizado_por: session ? session.user.id : null,
    atualizado_em: new Date().toISOString()
  }, { onConflict: 'professor_id,mes_competencia' });
  return { error: e3 };
}

/* Histórico de pagamentos de TODOS os professores num mês — usado pra somar o
   "Total pago" (a linha de estado atual só guarda o último "Salvar", não a
   soma das parcelas do mês). */
async function dyseListPagamentosHistoricoMes(mes){
  const { data, error } = await sb
    .from('pagamentos_professores_historico')
    .select('*')
    .eq('mes_competencia', mes);
  return error ? [] : data;
}

/* ---------- Descontos no pagamento do professor (ex.: plano de saúde) ---------- */
async function dyseListDescontosProfessor(mes){
  let q = sb.from('descontos_professor').select('*').order('criado_em', { ascending: false });
  if(mes) q = q.eq('mes_competencia', mes);
  const { data, error } = await q;
  return error ? [] : data;
}
async function dyseCreateDescontoProfessor(professorId, mes, campos){
  const session = await dyseGetSession();
  const { data, error } = await sb.from('descontos_professor').insert({
    professor_id: professorId,
    mes_competencia: mes,
    tipo: campos.tipo || 'outro',
    valor: campos.valor,
    descricao: campos.descricao || null,
    criado_por: session ? session.user.id : null
  }).select('*').maybeSingle();
  return { data, error };
}
async function dyseDeleteDescontoProfessor(id){
  const { error } = await sb.from('descontos_professor').delete().eq('id', id);
  return { error };
}

/* ---------- Pagamentos extras ao professor (valor fixo, sem aluno) ----------
   Speaking Club / bônus de coordenação / retroativo. Vigência por mês:
   mes_inicio até mes_fim (null = todo mês até encerrar). Meses no formato
   'YYYY-MM-01', então comparar como string já ordena certo. */
const DYSE_EXTRA_TIPO_LABELS = { speaking_club: 'Speaking Club', bonus_coordenadora: 'Bônus coordenadora', pagamento_retroativo: 'Pagamento retroativo', outro: 'Outros' };

function dyseExtraVigenteNoMes(extra, mes){
  const ini = String(extra.mes_inicio || '').slice(0, 10);
  const fim = extra.mes_fim ? String(extra.mes_fim).slice(0, 10) : null;
  return ini <= mes && (!fim || fim >= mes);
}
async function dyseListExtrasProfessor(mes){
  let q = sb.from('extras_professor').select('*').order('criado_em', { ascending: false });
  if(mes) q = q.lte('mes_inicio', mes).or('mes_fim.is.null,mes_fim.gte.' + mes);
  const { data, error } = await q;
  return error ? [] : data;
}
async function dyseListMyExtras(){
  const session = await dyseGetSession();
  if(!session) return [];
  const { data, error } = await sb
    .from('extras_professor')
    .select('*')
    .eq('professor_id', session.user.id);
  return error ? [] : data;
}
async function dyseCreateExtraProfessor(professorId, campos){
  const session = await dyseGetSession();
  const { data, error } = await sb.from('extras_professor').insert({
    professor_id: professorId,
    tipo: campos.tipo,
    valor: campos.valor,
    descricao: campos.descricao || null,
    mes_inicio: campos.mes_inicio,
    mes_fim: campos.mes_fim || null,
    criado_por: session ? session.user.id : null
  }).select('*').maybeSingle();
  return { data, error };
}
async function dyseEncerrarExtraProfessor(id, mesFim){
  const { error } = await sb.from('extras_professor').update({ mes_fim: mesFim }).eq('id', id);
  return { error };
}
async function dyseDeleteExtraProfessor(id){
  const { error } = await sb.from('extras_professor').delete().eq('id', id);
  return { error };
}

/* ---------- Fechamento mensal ---------- */
async function dyseListFechamentos(){
  const { data, error } = await sb.from('fechamentos_mensais').select('*').order('mes_competencia', { ascending: false });
  return error ? [] : data;
}

/* Lista avisos de pendência antes de fechar o mês (seção 9 do briefing).
   Array vazio = nenhuma pendência encontrada. Cada aviso traz "itens" (ids
   de aluno/professor envolvidos) pra quem quiser exibir o detalhe (ex: caixa
   expansiva na tela de Fechamento). */
async function dyseValidarFechamento(mes){
  const avisos = [];
  await dyseGerarMensalidadesDoMes(mes);
  const [historico, mensalidades, pagamentos] = await Promise.all([
    dyseListAlunoFinanceiroHistorico(),
    dyseListMensalidades(mes),
    dyseListPagamentosProfessores(mes)
  ]);

  const ativosSemModalidade = historico.filter(h => !h.data_fim && h.situacao === 'ativo' && !h.modalidade_id);
  if(ativosSemModalidade.length) avisos.push({
    texto: ativosSemModalidade.length + ' aluno(s) ativo(s) sem modalidade definida.',
    itens: ativosSemModalidade.map(h => ({ tipo: 'aluno', id: h.aluno_id }))
  });

  const ativosSemProfessor = historico.filter(h => !h.data_fim && h.situacao === 'ativo' && !h.professor_id);
  if(ativosSemProfessor.length) avisos.push({
    texto: ativosSemProfessor.length + ' aluno(s) ativo(s) sem professor responsável.',
    itens: ativosSemProfessor.map(h => ({ tipo: 'aluno', id: h.aluno_id }))
  });

  const semValorRecebido = mensalidades.filter(m => !m.valor_recebido || Number(m.valor_recebido) <= 0);
  if(semValorRecebido.length) avisos.push({
    texto: semValorRecebido.length + ' aluno(s) sem valor recebido cadastrado neste mês.',
    itens: semValorRecebido.map(m => ({ tipo: 'aluno', id: m.aluno_id }))
  });

  const professoresComAluno = new Set(mensalidades.map(m => m.professor_id).filter(Boolean));
  const professoresComPagamento = new Set(pagamentos.map(p => p.professor_id));
  const professoresSemCalculo = [...professoresComAluno].filter(id => !professoresComPagamento.has(id));
  if(professoresSemCalculo.length) avisos.push({
    texto: professoresSemCalculo.length + ' professor(es) sem pagamento lançado neste mês.',
    itens: professoresSemCalculo.map(id => ({ tipo: 'professor', id }))
  });

  const pendentes = pagamentos.filter(p => p.status === 'pendente');
  if(pendentes.length) avisos.push({
    texto: pendentes.length + ' pagamento(s) de professor ainda pendente(s).',
    itens: pendentes.map(p => ({ tipo: 'professor', id: p.professor_id }))
  });

  return avisos;
}

async function dyseFecharMes(mes, observacao){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;

  await dyseGerarMensalidadesDoMes(mes); // garante que o mês está com os dados mais recentes antes de congelar
  await sb.from('mensalidades').update({ fechado: true }).eq('mes_competencia', mes);
  await sb.from('gastos_personalizados').update({ fechado: true }).eq('mes_competencia', mes);

  const { data, error } = await sb
    .from('fechamentos_mensais')
    .upsert({
      mes_competencia: mes,
      fechado_em: new Date().toISOString(),
      fechado_por: userId,
      reaberto_em: null,
      reaberto_por: null,
      observacao: observacao || null
    }, { onConflict: 'mes_competencia' })
    .select('*')
    .maybeSingle();
  return { data, error };
}

async function dyseReabrirMes(mes, motivo){
  const session = await dyseGetSession();
  const userId = session ? session.user.id : null;

  const { error } = await sb
    .from('fechamentos_mensais')
    .update({
      fechado_em: null,
      reaberto_em: new Date().toISOString(),
      reaberto_por: userId,
      observacao: motivo || null
    })
    .eq('mes_competencia', mes);
  if(error) return { error };

  await sb.from('mensalidades').update({ fechado: false }).eq('mes_competencia', mes);
  await sb.from('gastos_personalizados').update({ fechado: false }).eq('mes_competencia', mes);
  await dyseGerarMensalidadesDoMes(mes); // recalcula na hora — reabrir sozinho só destrava, não atualiza os dados
  return { error: null };
}

/* ---------- Calendário letivo ----------
   calendario_letivo = 1 linha por ano (config + flag "publicado");
   calendario_letivo_dias = 1 linha por dia marcado. A RLS deixa aluno/
   professor lerem só ano publicado; escrita é só is_admin(). */
async function dyseGetCalendarioConfig(ano){
  const { data, error } = await sb
    .from('calendario_letivo')
    .select('*')
    .eq('ano_letivo', ano)
    .maybeSingle();
  return error ? null : data;
}

async function dyseListCalendarioDias(ano){
  const { data, error } = await sb
    .from('calendario_letivo_dias')
    .select('*')
    .eq('ano_letivo', ano)
    .order('data', { ascending: true });
  return error ? [] : data;
}

/* Garante que a linha do ano existe (FK de calendario_letivo_dias) sem
   sobrescrever config/publicado se já existir. */
async function dyseEnsureCalendarioAno(ano){
  return sb.from('calendario_letivo')
    .upsert({ ano_letivo: ano }, { onConflict: 'ano_letivo', ignoreDuplicates: true });
}

async function dyseSaveCalendarioConfig(ano, campos){
  const session = await dyseGetSession();
  const { error } = await sb.from('calendario_letivo').upsert({
    ano_letivo: ano,
    inicio_ano: campos.inicio_ano || null,
    fim_ano: campos.fim_ano || null,
    total_dias_letivos: campos.total_dias_letivos || null,
    total_semanas_letivas: campos.total_semanas_letivas || null,
    observacao: campos.observacao || null,
    atualizado_por: session ? session.user.id : null,
    atualizado_em: new Date().toISOString()
  }, { onConflict: 'ano_letivo' });
  return { error };
}

async function dyseSetCalendarioPublicado(ano, publicado){
  const session = await dyseGetSession();
  await dyseEnsureCalendarioAno(ano);
  const { error } = await sb.from('calendario_letivo')
    .update({ publicado: !!publicado, atualizado_por: session ? session.user.id : null, atualizado_em: new Date().toISOString() })
    .eq('ano_letivo', ano);
  return { error };
}

/* Marca um dia (upsert por data). tipo null/'' apaga a marcação do dia. */
async function dyseSetCalendarioDia(ano, dataISO, tipo, titulo){
  const session = await dyseGetSession();
  if(!tipo){
    const { error } = await sb.from('calendario_letivo_dias').delete().eq('data', dataISO);
    return { error };
  }
  const ensure = await dyseEnsureCalendarioAno(ano);
  if(ensure.error) return { error: ensure.error };
  const { error } = await sb.from('calendario_letivo_dias').upsert({
    ano_letivo: ano,
    data: dataISO,
    tipo: tipo,
    titulo: titulo || null,
    atualizado_por: session ? session.user.id : null,
    atualizado_em: new Date().toISOString()
  }, { onConflict: 'data' });
  return { error };
}

/* Marca todos os dias de iniISO até fimISO (inclusive) com o mesmo tipo/
   título — usado pelo "repetir até" do popover. */
async function dyseSetCalendarioIntervalo(ano, iniISO, fimISO, tipo, titulo){
  const session = await dyseGetSession();
  const ensure = await dyseEnsureCalendarioAno(ano);
  if(ensure.error) return { error: ensure.error };
  const linhas = [];
  const pad2 = n => (n < 10 ? '0' : '') + n;
  const d = new Date(iniISO + 'T00:00:00');
  const fim = new Date(fimISO + 'T00:00:00');
  while(d <= fim){
    linhas.push({
      ano_letivo: ano,
      data: d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()),
      tipo: tipo,
      titulo: titulo || null,
      atualizado_por: session ? session.user.id : null,
      atualizado_em: new Date().toISOString()
    });
    d.setDate(d.getDate() + 1);
  }
  if(!linhas.length) return { error: null };
  const { error } = await sb.from('calendario_letivo_dias').upsert(linhas, { onConflict: 'data' });
  return { error };
}

/* ======================================================================
   TROCA DE PAINEL — seletor "Gestão · Professor · Aluno"
   Pra quem tem mais de um papel. Controle segmentado (Material): o painel
   em que a pessoa está fica preenchido; os outros são links. Recebe a
   lista [{ href, active }] montada por cada painel e devolve o HTML ('' se
   só houver um painel).
   ====================================================================== */
const DYSE_PAINEIS = {
  '/gestao.html':        { label: 'Gestão',    icon: 'admin_panel_settings' },
  '/professora.html':    { label: 'Professor', icon: 'co_present' },
  '/area-do-aluno.html': { label: 'Aluno',     icon: 'school' }
};
function dyseHtmlTrocaPainel(links){
  if(!document.getElementById('dyPainelSwitchCss')){
    const css = document.createElement('style');
    css.id = 'dyPainelSwitchCss';
    css.textContent =
      '.dy-painel-switch{display:inline-flex; align-items:center; gap:2px; padding:4px; background:#fff; border:1px solid #F1E4D6; border-radius:999px; box-shadow:0 2px 10px rgba(58,29,16,.06);}' +
      '.dy-ps-item{display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:36px; padding:0 14px; border-radius:999px; font-size:.82rem; font-weight:600; color:#562915; text-decoration:none; white-space:nowrap; transition:background .15s, color .15s; -webkit-tap-highlight-color:transparent;}' +
      '.dy-ps-item .msr{font-size:18px; vertical-align:0;}' +
      '.dy-ps-item:hover{background:#FFF3E6;}' +
      '.dy-ps-item.on{background:#D03B55; color:#fff; box-shadow:0 2px 8px rgba(208,59,85,.35); cursor:default;}' +
      '.dy-ps-item.on .msr{font-variation-settings:\'FILL\' 1;}' +
      '.dy-ps-item:focus-visible{outline:3px solid rgba(208,59,85,.35); outline-offset:2px;}' +
      '@media (max-width:900px){.dy-painel-switch{display:flex; width:100%;} .dy-ps-item{flex:1 1 0; min-width:0; min-height:40px; padding:0 8px;}}';
    document.head.appendChild(css);
  }
  if(!links || links.length < 2) return '';
  return '<div class="dy-painel-switch" role="navigation" aria-label="Trocar de painel">' + links.map(l => {
    const p = DYSE_PAINEIS[l.href] || { label: l.label || '', icon: 'dashboard' };
    return '<a href="' + l.href + '" class="dy-ps-item' + (l.active ? ' on' : '') + '"' + (l.active ? ' aria-current="page"' : '') + '>' +
      '<span class="msr" aria-hidden="true">' + p.icon + '</span><span>' + p.label + '</span></a>';
  }).join('') + '</div>';
}

/* ======================================================================
   SINO DE AVISOS NO CELULAR — sobe pro topo vermelho, ao lado do Sair
   (no computador continua na barra de cima). Move o próprio elemento, então
   o painel de avisos e o contador seguem funcionando igual.
   ====================================================================== */
(function dyseSinoNoTopoCelular(){
  function montar(){
    const sino = document.querySelector('.avisos-wrap');
    const acoes = document.querySelector('.mob-actions');
    if(!sino || !acoes) return;
    const css = document.createElement('style');
    css.textContent =
      '.mob-actions .avisos-wrap{display:inline-flex;}' +
      '.mob-actions .topbar-bell{width:44px; height:44px; border:none !important; background:transparent !important; box-shadow:none !important; color:#fff !important; border-radius:50%;}' +
      '.mob-actions .topbar-bell:hover, .mob-actions .topbar-bell:active{background:rgba(255,255,255,.16) !important;}' +
      '.mob-actions .topbar-bell svg{width:22px; height:22px;}' +
      // TEM AVISO NÃO LIDO: sino em destaque (balança de tempos em tempos,
      // anel pulsando e contador amarelo) — no topo vermelho e no computador
      '@keyframes dyseSinoBalanca{0%,84%,100%{transform:rotate(0)}87%{transform:rotate(16deg)}90%{transform:rotate(-14deg)}93%{transform:rotate(10deg)}96%{transform:rotate(-6deg)}}' +
      '@keyframes dyseSinoAnel{0%{box-shadow:0 0 0 0 rgba(240,162,36,.75)}70%{box-shadow:0 0 0 10px rgba(240,162,36,0)}100%{box-shadow:0 0 0 0 rgba(240,162,36,0)}}' +
      '.topbar-bell.tem-aviso{position:relative; background:#D03B55 !important; border-color:#D03B55 !important; color:#fff !important; animation:dyseSinoAnel 1.8s ease-out infinite;}' +
      '.mob-actions .topbar-bell.tem-aviso{background:rgba(255,255,255,.22) !important;}' +
      '.topbar-bell.tem-aviso svg{animation:dyseSinoBalanca 3.5s ease-in-out infinite; transform-origin:50% 10%;}' +
      '.topbar-bell.tem-aviso .avisos-badge, .topbar-bell.tem-aviso .topbar-bell-badge{display:flex !important; align-items:center; justify-content:center; top:-3px; right:-3px; min-width:20px; height:20px; padding:0 5px; border-radius:999px; background:#F0A224 !important; color:#3A1D10 !important; font-size:.7rem; font-weight:800; line-height:1; border:2px solid #fff; box-shadow:0 2px 6px rgba(58,29,16,.3);}' +
      '@media (prefers-reduced-motion:reduce){.topbar-bell.tem-aviso, .topbar-bell.tem-aviso svg{animation:none;}}' +
      // painel de avisos no celular: largura da tela, logo abaixo do topo
      '.mob-actions .avisos-panel{position:fixed; top:64px; left:12px; right:12px; width:auto; z-index:200;}' +
      // barra de cima sem nada (sem seletor de painel e sem sino): some
      '@media (max-width:900px){.topbar:has(.topbar-links:empty):not(:has(.avisos-wrap)){display:none;}}';
    document.head.appendChild(css);
    const marcador = document.createComment('lugar do sino');
    sino.parentNode.insertBefore(marcador, sino);
    const mq = window.matchMedia('(max-width:900px)');
    const aplicar = () => {
      if(mq.matches){
        const sair = acoes.lastElementChild;
        if(sino.parentNode !== acoes) acoes.insertBefore(sino, sair);
      } else if(sino.parentNode === acoes){
        marcador.parentNode.insertBefore(sino, marcador.nextSibling);
      }
    };
    aplicar();
    if(mq.addEventListener) mq.addEventListener('change', aplicar); else if(mq.addListener) mq.addListener(aplicar);
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', montar);
  else montar();
})();

/* ======================================================================
   IDIOMA — botão "English / Português" (tradução automática do Google)
   Só nos painéis com menu lateral (aluno, professor, gestão): as páginas
   de exercício já são em inglês e ficam de fora (a tradução mexeria no
   texto que a correção lê). A escolha fica no cookie "googtrans" do
   próprio Google, então vale pra todas as telas até trocar de novo.
   ====================================================================== */
function dyseIdiomaAtual(){
  return /(?:^|;\s*)googtrans=\/pt\/en/.test(document.cookie) ? 'en' : 'pt';
}

/* Liga/desliga a tradução no navegador (cookie do Google) e recarrega. */
function dyseAplicarIdioma(idioma){
  const host = location.hostname;
  const dominios = ['', 'domain=' + host + ';'];
  if(host.split('.').length > 1) dominios.push('domain=.' + host.split('.').slice(-2).join('.') + ';');
  if(idioma === 'en'){
    document.cookie = 'googtrans=/pt/en; path=/';
  } else {
    dominios.forEach(d => { document.cookie = 'googtrans=; ' + d + 'path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT'; });
  }
  location.reload();
}

/* Botão de idioma: pergunta se a troca vira o padrão do usuário (salvo no
   cadastro de login dele — auth user_metadata.idioma — vale em qualquer
   aparelho) ou se é só agora. */
function dyseTrocarIdioma(){
  const novo = dyseIdiomaAtual() === 'en' ? 'pt' : 'en';
  const nomeIdioma = novo === 'en' ? 'inglês' : 'português';
  const old = document.getElementById('dyseIdiomaDlg'); if(old) old.remove();
  const dlg = document.createElement('div');
  dlg.id = 'dyseIdiomaDlg';
  dlg.className = 'notranslate';
  dlg.setAttribute('translate', 'no');
  dlg.setAttribute('role', 'dialog');
  dlg.setAttribute('aria-modal', 'true');
  dlg.setAttribute('aria-labelledby', 'dyseIdiomaTit');
  dlg.innerHTML =
    '<div class="dyse-idioma-card">' +
      '<div class="dyse-idioma-ic"><span class="msr" aria-hidden="true">translate</span></div>' +
      '<h3 id="dyseIdiomaTit">Mudar para ' + nomeIdioma + '</h3>' +
      '<p>Quer que o sistema abra sempre em ' + nomeIdioma + ' quando você entrar?</p>' +
      '<div class="dyse-idioma-acoes">' +
        '<button type="button" data-r="sempre" class="dyse-idioma-pri">Sempre em ' + nomeIdioma + '</button>' +
        '<button type="button" data-r="agora">Só agora</button>' +
        '<button type="button" data-r="cancelar" class="dyse-idioma-link">Cancelar</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(dlg);
  const fechar = () => dlg.remove();
  dlg.addEventListener('click', ev => { if(ev.target === dlg) fechar(); });
  document.addEventListener('keydown', function esc(ev){ if(ev.key === 'Escape'){ fechar(); document.removeEventListener('keydown', esc); } });
  dlg.querySelector('[data-r="cancelar"]').addEventListener('click', fechar);
  dlg.querySelector('[data-r="agora"]').addEventListener('click', () => dyseAplicarIdioma(novo));
  dlg.querySelector('[data-r="sempre"]').addEventListener('click', async ev => {
    ev.target.disabled = true;
    ev.target.textContent = 'Salvando...';
    try{
      const { error } = await sb.auth.updateUser({ data: { idioma: novo } });
      if(error) console.error('Idioma padrão:', error);
    }catch(e){ console.error('Idioma padrão:', e); }
    try{ sessionStorage.setItem('dyse_idioma_aplicado', '1'); }catch(e){}
    dyseAplicarIdioma(novo);
  });
  dlg.querySelector('[data-r="sempre"]').focus();
}

/* Ao entrar: aplica o idioma padrão salvo no usuário, uma vez por sessão do
   navegador (assim o "Só agora" continua valendo enquanto ele navega). */
async function dyseAplicarIdiomaPadrao(){
  let ja = false;
  try{ ja = sessionStorage.getItem('dyse_idioma_aplicado') === '1'; }catch(e){}
  if(ja) return;
  try{ sessionStorage.setItem('dyse_idioma_aplicado', '1'); }catch(e){}
  try{
    const { data } = await sb.auth.getSession();
    const meta = data && data.session && data.session.user && data.session.user.user_metadata;
    const padrao = meta && meta.idioma;
    if((padrao === 'en' || padrao === 'pt') && padrao !== dyseIdiomaAtual()) dyseAplicarIdioma(padrao);
  }catch(e){ console.error('Idioma padrão:', e); }
}

(function dyseMontarIdioma(){
  function montar(){
    const footers = document.querySelectorAll('.sidebar-footer');
    if(!footers.length) return;   // só nos painéis
    const en = dyseIdiomaAtual() === 'en';
    const rotulo = en ? 'Português' : 'English';
    const dica = en ? 'Voltar para português' : 'Translate the system to English';

    const css = document.createElement('style');
    css.textContent =
      // esconde a barra/balões do Google e não deixa a página "pular"
      'iframe.skiptranslate, .goog-te-banner-frame, #goog-gt-tt, .goog-te-balloon-frame, #google_translate_element{display:none !important;}' +
      'body{top:0 !important; position:static !important;}' +
      '.goog-text-highlight{background:none !important; box-shadow:none !important;}' +
      'button.dyse-lang-btn{width:100%; border:none; font-family:inherit; text-align:left; cursor:pointer;}' +
      // pergunta "sempre ou só agora" (diálogo Material)
      '#dyseIdiomaDlg{position:fixed; inset:0; z-index:9999; background:rgba(58,29,16,.45); display:flex; align-items:center; justify-content:center; padding:16px; font-family:Poppins, Arial, sans-serif;}' +
      '.dyse-idioma-card{background:#fff; border-radius:24px; padding:24px; width:100%; max-width:360px; box-shadow:0 20px 50px rgba(58,29,16,.3); text-align:center; color:#3A1D10;}' +
      '.dyse-idioma-ic{width:48px; height:48px; border-radius:14px; background:#FCE4E4; color:#D03B55; display:inline-flex; align-items:center; justify-content:center; margin-bottom:10px;}' +
      '.dyse-idioma-ic .msr{font-size:26px; vertical-align:0;}' +
      '.dyse-idioma-card h3{margin:0 0 6px; font-size:1.1rem; font-weight:600;}' +
      '.dyse-idioma-card p{margin:0 0 18px; font-size:.9rem; line-height:1.45; color:#562915;}' +
      '.dyse-idioma-acoes{display:flex; flex-direction:column; gap:8px;}' +
      '.dyse-idioma-acoes button{min-height:46px; border-radius:999px; border:1.5px solid #EFDCCB; background:#fff; color:#3A1D10; font:inherit; font-weight:600; font-size:.92rem; cursor:pointer;}' +
      '.dyse-idioma-acoes button:hover{background:#FFF3E6;}' +
      '.dyse-idioma-acoes button:focus{outline:none;} .dyse-idioma-acoes button:focus-visible{outline:3px solid rgba(208,59,85,.35); outline-offset:2px;}' +
      '.dyse-idioma-acoes .dyse-idioma-pri{background:#D03B55; border-color:#D03B55; color:#fff;}' +
      '.dyse-idioma-acoes .dyse-idioma-pri:hover{background:#B22C44;}' +
      '.dyse-idioma-acoes .dyse-idioma-link{border:none; background:none; color:#562915; font-weight:500; min-height:40px;}';
    document.head.appendChild(css);
    dyseAplicarIdiomaPadrao();

    footers.forEach(f => {
      const b = document.createElement('button');
      b.type = 'button';
      // mesma moldura do "Precisa de ajuda?", logo acima dele
      b.className = 'sidebar-help dyse-lang-btn notranslate';
      b.setAttribute('translate', 'no');
      b.title = dica;
      b.innerHTML = '<span class="sidebar-help-icon"><span class="msr" aria-hidden="true">translate</span></span>' +
        '<span><b>' + rotulo + '</b>' + (en ? 'Voltar para português' : 'Translate the system') + '</span>';
      b.addEventListener('click', dyseTrocarIdioma);
      f.insertBefore(b, f.querySelector('.sidebar-help') || f.firstChild);
    });
    // celular do aluno: ícone ao lado de Suporte/Sair
    document.querySelectorAll('.mob-actions').forEach(m => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mob-icon-btn notranslate';
      b.setAttribute('translate', 'no');
      b.setAttribute('aria-label', dica);
      b.title = rotulo;
      b.innerHTML = '<span class="msr" aria-hidden="true">translate</span>';
      b.addEventListener('click', dyseTrocarIdioma);
      m.insertBefore(b, m.firstChild);
    });
    // marca "dyse" (logo em texto) nunca é traduzida
    document.querySelectorAll('.fmark').forEach(el => { el.classList.add('notranslate'); el.setAttribute('translate', 'no'); });

    if(!en) return;
    const alvo = document.createElement('div');
    alvo.id = 'google_translate_element';
    document.body.appendChild(alvo);
    window.dyseGoogleTradutorPronto = function(){
      try{
        new google.translate.TranslateElement({ pageLanguage: 'pt', includedLanguages: 'en', autoDisplay: false }, 'google_translate_element');
      }catch(e){ console.error('Tradução:', e); }
    };
    const s = document.createElement('script');
    s.src = 'https://translate.google.com/translate_a/element.js?cb=dyseGoogleTradutorPronto';
    s.async = true;
    document.head.appendChild(s);
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', montar);
  else montar();
})();

/* ======================================================================
   VERSÃO NOVA NO AR: atualiza as abas que ficaram abertas.
   O celular guarda a página aberta por dias e não busca a versão nova
   sozinho. Aqui cada painel anota a "impressão digital" (ETag da Vercel)
   da própria página e do dyse-auth.js; ao voltar pra aba, ao restaurar do
   cache do navegador e a cada 5 min confere de novo. Mudou:
   - aba ficou escondida 5+ min (ou restaurada do cache) → recarrega sozinha;
   - senão → aviso discreto com botão "Atualizar" (não perde nada digitado).
   Fora das páginas de atividade (recarregar no meio de uma perderia o progresso).
   ====================================================================== */
(function dyseVigiarVersao(){
  if(/^\/atividades\//.test(location.pathname)) return;
  if(!/^https?:$/.test(location.protocol) || /^(localhost|127\.)/.test(location.hostname)) return;
  const ALVOS = [location.pathname, '/assets/dyse-auth.js'];
  let base = null, escondidaEm = 0, avisado = false;
  const impressao = () => Promise.all(ALVOS.map(u =>
    fetch(u, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' })
      .then(r => r.ok ? (r.headers.get('etag') || '') : '')
      .catch(() => '')
  )).then(l => l.every(Boolean) ? l.join('|') : null);

  function aviso(){
    if(avisado || document.getElementById('dyseVersaoNova')) return;
    avisado = true;
    const d = document.createElement('div');
    d.id = 'dyseVersaoNova';
    d.setAttribute('role', 'status');
    d.style.cssText = 'position:fixed; left:50%; bottom:18px; transform:translateX(-50%); z-index:99999; display:flex; align-items:center; gap:12px; max-width:calc(100% - 24px); padding:10px 10px 10px 16px; background:#3A1D10; color:#fff; border-radius:14px; box-shadow:0 10px 30px rgba(0,0,0,.25); font:600 .85rem Poppins, system-ui, sans-serif;';
    d.innerHTML = '<span>Tem uma versão nova do DYSE.</span>' +
      '<button type="button" style="flex:none; border:none; border-radius:10px; padding:8px 14px; background:#D03B55; color:#fff; font:700 .82rem Poppins, system-ui, sans-serif; cursor:pointer;">Atualizar</button>';
    d.querySelector('button').onclick = () => location.reload();
    document.body.appendChild(d);
  }

  async function conferir(podeRecarregar){
    const agora = await impressao();
    if(!agora) return;
    if(!base){ base = agora; return; }
    if(agora === base) return;
    if(podeRecarregar) location.reload();
    else aviso();
  }

  conferir(false);
  setInterval(() => { if(!document.hidden) conferir(false); }, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if(document.hidden){ escondidaEm = Date.now(); return; }
    conferir(escondidaEm && Date.now() - escondidaEm >= 5 * 60 * 1000);
  });
  window.addEventListener('pageshow', e => { if(e.persisted) conferir(true); });
})();
