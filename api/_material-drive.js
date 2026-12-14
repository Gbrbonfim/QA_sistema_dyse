/* ======================================================================
   DYSE · Módulo (Vercel) — material das turmas pelo Google Drive
   Roda dentro de api/gerar-audio.js (?modulo=material-drive): o plano Hobby
   da Vercel aceita no máximo 12 funções. A URL pública continua
   /api/material-drive (rewrite no vercel.json).
   ----------------------------------------------------------------------
   Seção 50 do supabase-schema.sql. Automatiza o que o professor fazia à mão:
   abrir o slide "pai" do nível, fazer uma cópia na conta dele e liberar para
   os alunos da turma.

   Como funciona
   - Cada matéria (nível) pode ter uma PASTA CENTRAL no Drive
     (materias.drive_pasta_id). Os arquivos dela seguem o nome do Classroom:
       "Class 03: Guess the Country"            → aula 3
       "Class 01 and 02: The World of English"  → aulas 1 e 2 (mesmo slide)
   - Sincronizar (acao=sincronizar):
     1. Pasta central → Material base: aula nova vira linha em nivel_aulas
        (com o link do slide); slide trocado/alterado atualiza a linha.
     2. Para cada turma ativa (não arquivada) que usa a matéria e tem
        professor: cria a cópia do slide NA CONTA DO PROFESSOR (pasta
        "DYSE - <turma>"), libera "qualquer pessoa com o link pode ver" (como
        sempre foi; por e-mail excluía quem não tem conta Google) e grava o link em turma_aula_material. Um slide de duas aulas
        vira UMA cópia ligada às duas.
     3. Slide pai alterado depois da cópia: turma que ainda NÃO teve a aula
        (ministrada_em vazio) ganha cópia nova (a antiga é renomeada e
        mantida); turma que já teve fica com a cópia anotada.
     4. Acesso: aluno novo na turma ganha acesso; ex-aluno perde.
     Cópias feitas à mão (sem drive_copia_id) nunca são tocadas.
   - Áudio: trocar a "versão" do arquivo de áudio no Drive (mesmo ID) chega a
     todas as cópias sem copiar nada.

   Quem chama
   - Gestão (botão "Sincronizar agora"): Authorization: Bearer <token admin>.
   - Agendamento (pg_cron no Supabase, a cada 15 min): cabeçalho
     x-dyse-cron: <DYSE_CRON_SECRET>.
   - ?dry=1: só diz o que faria, sem mexer no Drive nem no banco.
   - ?materia=<slug>: só uma matéria.

   Configuração (uma vez, Vercel → Settings → Environment Variables):
     SUPABASE_SERVICE_ROLE_KEY  (já existe)
     GOOGLE_SA_EMAIL            e-mail da conta de serviço do Google Cloud
     GOOGLE_SA_PRIVATE_KEY      chave privada da conta de serviço (o campo
                                "private_key" do JSON, com os \n)
     GOOGLE_ADMIN_EMAIL         conta Workspace dona das pastas centrais
     DYSE_CRON_SECRET           segredo longo e aleatório (o mesmo do pg_cron)
   No Admin do Workspace: Segurança → Acesso e controle de dados → Controles
   de API → Delegação em todo o domínio → adicionar o Client ID da conta de
   serviço com o escopo https://www.googleapis.com/auth/drive
   ====================================================================== */

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const SUPABASE_URL = 'https://vnpjsjrqghttsagbssxx.supabase.co';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SA_EMAIL = process.env.GOOGLE_SA_EMAIL;
const SA_KEY = (process.env.GOOGLE_SA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
const ADMIN_EMAIL = process.env.GOOGLE_ADMIN_EMAIL;
const CRON_SECRET = process.env.DYSE_CRON_SECRET;
const DRIVE = 'https://www.googleapis.com/drive/v3';
const SLIDES_MIME = 'application/vnd.google-apps.presentation';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

/* ---------- Google: token da conta de serviço agindo como um usuário ---------- */
const TOKENS = {};
const SCOPE_DRIVE = 'https://www.googleapis.com/auth/drive';
const SCOPE_MEET = 'https://www.googleapis.com/auth/meetings.space.readonly';
// Escopos pedidos separados: se a delegação do Meet não estiver liberada,
// só as gravações falham — o material continua sincronizando.
async function tokenGoogle(subject, scope){
  scope = scope || SCOPE_DRIVE;
  const chave = subject + '|' + scope;
  const c = TOKENS[chave];
  if(c && c.exp > Date.now() + 60000) return c.token;
  const agora = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const corpo = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: SA_EMAIL, sub: subject, scope: scope,
    aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600
  });
  const assinatura = crypto.createSign('RSA-SHA256').update(corpo).sign(SA_KEY, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: corpo + '.' + assinatura })
  });
  const j = await r.json();
  if(!r.ok) throw new Error('Google recusou o acesso como ' + subject + ': ' + (j.error_description || j.error || r.status));
  TOKENS[chave] = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}
async function drive(subject, metodo, caminho, corpo, query){
  const url = new URL(DRIVE + caminho);
  Object.entries(Object.assign({ supportsAllDrives: 'true' }, query || {})).forEach(([k, v]) => url.searchParams.set(k, v));
  const r = await fetch(url, {
    method: metodo,
    headers: Object.assign({ Authorization: 'Bearer ' + await tokenGoogle(subject) }, corpo ? { 'Content-Type': 'application/json' } : {}),
    body: corpo ? JSON.stringify(corpo) : undefined
  });
  if(r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error('Drive ' + metodo + ' ' + caminho + ': ' + ((j.error && j.error.message) || r.status));
  return j;
}
async function listarPasta(subject, pastaId, extraQ){
  const itens = [];
  let pageToken = '';
  do{
    const j = await drive(subject, 'GET', '/files', null, Object.assign({
      q: "'" + pastaId + "' in parents and trashed = false" + (extraQ ? ' and ' + extraQ : ''),
      fields: 'nextPageToken, files(id, name, mimeType, modifiedTime, webViewLink, owners(emailAddress))',
      pageSize: '200', includeItemsFromAllDrives: 'true', corpora: 'allDrives'
    }, pageToken ? { pageToken } : {}));
    itens.push(...(j.files || []));
    pageToken = j.nextPageToken || '';
  } while(pageToken);
  return itens;
}

/* "Class 01 and 02: The World of English" → { aulas: [1, 2], topico } */
function lerNomeAula(nome){
  const m = /^\s*(?:class|aula)\s*0*(\d{1,3})(?:\s*(?:and|e|&|a|-|–)\s*0*(\d{1,3}))?\s*[:\-–]\s*(.+?)\s*$/i.exec(nome || '');
  if(!m) return null;
  const a = Number(m[1]), b = m[2] ? Number(m[2]) : null;
  const aulas = b && b > a && b - a < 6 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : [a];
  return { aulas, topico: m[3] };
}
const idDoLink = url => { const m = /\/d\/([a-zA-Z0-9_-]{20,})/.exec(url || ''); return m ? m[1] : null; };

// O banco devolve "2026-12-08T15:13:32.311+00:00" e o Drive "2026-12-08T15:13:32.311Z":
// comparar como texto acusava alteração em toda sincronização.
const mesmoInstante = (a, b) => !!a && !!b && new Date(a).getTime() === new Date(b).getTime();

/* ---------- Pasta da turma no Drive do professor ----------
   Uma pasta por turma, com duas subpastas, pra professora saber o que é o quê:
     DYSE - <turma>/
       Material/     cópias dos slides (cada uma liberada por link)
       Gravações/    gravações do Meet (pasta liberada; link na área do aluno)
   Cópias que ficaram soltas na raiz (versão anterior) são movidas pra Material. */
const aspas = t => String(t).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
async function acharOuCriarPasta(email, nome, pai){
  const ex = await drive(email, 'GET', '/files', null, {
    q: "mimeType = '" + FOLDER_MIME + "' and name = '" + aspas(nome) + "' and '" + pai + "' in parents and trashed = false",
    fields: 'files(id, name, webViewLink)'
  });
  if(ex.files && ex.files[0]) return { pasta: ex.files[0], criada: false };
  const pasta = await drive(email, 'POST', '/files', { name: nome, mimeType: FOLDER_MIME, parents: [pai] }, { fields: 'id, name, webViewLink' });
  return { pasta, criada: true };
}
async function estruturaTurma(opts, anota, prof, turma){
  opts.estruturas = opts.estruturas || {};
  const chave = prof.email + '|' + turma.id;
  if(opts.estruturas[chave]) return opts.estruturas[chave];
  const nomeRaiz = 'DYSE - ' + turma.name;
  const raiz = await acharOuCriarPasta(prof.email, nomeRaiz, 'root');
  if(raiz.criada) anota('pasta', turma.name + ': pasta "' + nomeRaiz + '" criada na conta de ' + (prof.full_name || prof.email) + '.');
  const material = await acharOuCriarPasta(prof.email, 'Material', raiz.pasta.id);
  const soltas = await listarPasta(prof.email, raiz.pasta.id, "mimeType = '" + SLIDES_MIME + "'");
  for(const f of soltas) await drive(prof.email, 'PATCH', '/files/' + f.id, {}, { addParents: material.pasta.id, removeParents: raiz.pasta.id });
  if(soltas.length) anota('pasta', turma.name + ': ' + soltas.length + ' slide(s) organizados na subpasta "Material".');
  return (opts.estruturas[chave] = { raiz: raiz.pasta.id, material: material.pasta.id });
}

/* ---------- Sincronização ---------- */
async function sincronizar(sb, opts){
  const log = [];
  const anota = (tipo, msg, extra) => log.push(Object.assign({ tipo, msg }, extra || {}));
  let q = sb.from('materias').select('slug, name, drive_pasta_id, total_aulas, sem_registro').not('drive_pasta_id', 'is', null);
  if(opts.materia) q = q.eq('slug', opts.materia);
  const { data: materias, error } = await q;
  if(error) throw error;
  if(!materias || !materias.length){ anota('info', 'Nenhuma matéria com pasta central do Drive.'); return log; }

  for(const mat of materias){ try{
    // 1) Pasta central → Material base
    const arquivos = (await listarPasta(ADMIN_EMAIL, mat.drive_pasta_id, "mimeType = '" + SLIDES_MIME + "'"));
    const { data: aulasDb } = await sb.from('nivel_aulas').select('*').eq('materia_slug', mat.slug);
    const porNumero = {}; (aulasDb || []).forEach(a => { porNumero[a.numero] = a; });
    for(const f of arquivos){
      const info = lerNomeAula(f.name);
      if(!info){ anota('aviso', mat.name + ': "' + f.name + '" não segue o padrão "Class NN: Tópico" e foi ignorado.'); continue; }
      for(const n of info.aulas){
        const atual = porNumero[n];
        const linha = { materia_slug: mat.slug, numero: n, topico: info.topico, material_url: f.webViewLink, drive_arquivo_id: f.id, drive_modificado_em: f.modifiedTime, ativo: true };
        if(!atual){
          anota('base', mat.name + ': Aula ' + n + ' nova ("' + info.topico + '").');
          if(!opts.dry){ const { data: nova, error: e } = await sb.from('nivel_aulas').insert(linha).select().single(); if(e) throw e; porNumero[n] = nova; }
          else porNumero[n] = Object.assign({ id: 'novo-' + n }, linha);
        } else if(atual.drive_arquivo_id !== f.id || !mesmoInstante(atual.drive_modificado_em, f.modifiedTime) || atual.material_url !== f.webViewLink){
          const trocou = atual.drive_arquivo_id && atual.drive_arquivo_id !== f.id;
          anota('base', mat.name + ': Aula ' + n + (atual.drive_arquivo_id ? (trocou ? ' trocou de slide.' : ' foi alterada no Drive.') : ' ligada ao slide da pasta central.'));
          const patch = { topico: info.topico, material_url: f.webViewLink, drive_arquivo_id: f.id, drive_modificado_em: f.modifiedTime };
          if(!opts.dry){ const { error: e } = await sb.from('nivel_aulas').update(patch).eq('id', atual.id); if(e) throw e; }
          Object.assign(atual, patch);
        }
      }
    }
    const aulasDrive = Object.values(porNumero).filter(a => a.drive_arquivo_id && a.ativo !== false);

    // Aula nova na pasta central entra no currículo do nível: total_aulas
    // acompanha a maior aula, assim ela nasce ligada (dyseAulaAtivaPadrao)
    // e conta no Registro de Classe. Material extra não tem total.
    const maiorAula = Math.max(0, ...Object.keys(porNumero).map(Number));
    if(!mat.sem_registro && maiorAula > (mat.total_aulas || 0)){
      anota('base', mat.name + ': total de aulas ' + (mat.total_aulas || 0) + ' → ' + maiorAula + '.');
      if(!opts.dry){ const { error: e } = await sb.from('materias').update({ total_aulas: maiorAula }).eq('slug', mat.slug); if(e) throw e; }
      mat.total_aulas = maiorAula;
    }

    // 2) Turmas que usam a matéria
    const { data: tms } = await sb.from('turma_materias').select('turma_id').eq('materia_slug', mat.slug);
    const turmaIds = (tms || []).map(t => t.turma_id);
    if(!turmaIds.length) continue;
    const { data: turmas } = await sb.from('turmas').select('id, name, arquivada').in('id', turmaIds);
    // Uma turma com problema (ex.: professora fora do Workspace) não pode
    // travar as outras: registra o erro e segue.
    for(const turma of (turmas || []).filter(t => !t.arquivada)){
      try{ await sincronizarTurma(sb, opts, anota, mat, turma, aulasDrive); }
      catch(e){ anota('erro', turma.name + ': pulada (' + (e.message || String(e)) + ').'); }
    }
  }catch(e){ anota('erro', mat.name + ': sincronização interrompida (' + (e.message || String(e)) + ').'); } }
  return log;
}

async function sincronizarTurma(sb, opts, anota, mat, turma, aulasDrive){
  const { data: vinc } = await sb.from('teacher_turmas').select('teacher_id').eq('turma_id', turma.id);
  const profIds = (vinc || []).map(v => v.teacher_id);
  if(!profIds.length){ anota('aviso', turma.name + ': sem professor, cópias não criadas.'); return; }
  const { data: profs } = await sb.from('profiles').select('id, email, full_name').in('id', profIds);
  const prof = (profs || []).find(p => p.email);
  if(!prof){ anota('aviso', turma.name + ': professor sem e-mail cadastrado.'); return; }
  const dominio = String(ADMIN_EMAIL || '').split('@')[1];
  if(dominio && !String(prof.email).toLowerCase().endsWith('@' + dominio.toLowerCase())){
    anota('aviso', turma.name + ': professora com conta fora do Workspace (' + prof.email + ') — pulada; vincule uma conta @' + dominio + '.');
    return;
  }
  const { data: tams } = await sb.from('turma_aula_material').select('*').eq('turma_id', turma.id).in('nivel_aula_id', aulasDrive.map(a => a.id).filter(id => !String(id).startsWith('novo-')));
  const porAula = {}; (tams || []).forEach(t => { porAula[t.nivel_aula_id] = t; });

  const pastaDaTurma = async () => (await estruturaTurma(opts, anota, prof, turma)).material;
  if(!opts.dry) await estruturaTurma(opts, anota, prof, turma);

  // Agrupa por slide pai: um slide de duas aulas = uma cópia só.
  const porArquivo = {};
  aulasDrive.forEach(a => { (porArquivo[a.drive_arquivo_id] = porArquivo[a.drive_arquivo_id] || []).push(a); });
  for(const [arquivoId, aulas] of Object.entries(porArquivo)){
    const linhas = aulas.map(a => porAula[a.id]).filter(Boolean);
    if(linhas.some(l => l.material_url && !l.drive_copia_id)) continue;   // cópia feita à mão: não mexe
    const copia = linhas.find(l => l.drive_copia_id);
    const base = aulas[0];
    const desatualizada = copia && copia.copiado_de_modificado_em && new Date(copia.copiado_de_modificado_em) < new Date(base.drive_modificado_em);
    const jaDada = linhas.some(l => l.ministrada_em);
    const rotulo = turma.name + ' · Aula ' + aulas.map(a => a.numero).join(' e ');
    let copiaId = copia ? copia.drive_copia_id : null;

    if(!copia || (desatualizada && !jaDada)){
      anota('copia', rotulo + (copia ? ': slide pai mudou, cópia refeita.' : ': cópia criada na conta de ' + (prof.full_name || prof.email) + '.'));
      if(!opts.dry){
        const nomeBase = (await drive(ADMIN_EMAIL, 'GET', '/files/' + arquivoId, null, { fields: 'name' })).name;
        const nova = await drive(prof.email, 'POST', '/files/' + arquivoId + '/copy', { name: nomeBase + ' - ' + turma.name, parents: [await pastaDaTurma()] }, { fields: 'id, webViewLink' });
        if(copia){
          // A versão antiga fica guardada na pasta do professor, sem o link aberto.
          try{
            await drive(prof.email, 'PATCH', '/files/' + copia.drive_copia_id, { name: nomeBase + ' - ' + turma.name + ' (versão antiga)' });
            const velhas = (await drive(prof.email, 'GET', '/files/' + copia.drive_copia_id + '/permissions', null, { fields: 'permissions(id, role, type)' })).permissions || [];
            for(const p of velhas.filter(p => (p.type === 'user' || p.type === 'anyone') && p.role === 'reader')) await drive(prof.email, 'DELETE', '/files/' + copia.drive_copia_id + '/permissions/' + p.id);
          }catch(e){}
        }
        copiaId = nova.id;
        const agora = new Date().toISOString();
        const up = aulas.filter(a => !String(a.id).startsWith('novo-')).map(a => ({
          turma_id: turma.id, nivel_aula_id: a.id, material_url: nova.webViewLink, drive_copia_id: nova.id,
          copiado_de_modificado_em: base.drive_modificado_em, atualizado_em: agora, ativo: true,
          ministrada_em: (porAula[a.id] && porAula[a.id].ministrada_em) || null
        }));
        const { error: e } = await sb.from('turma_aula_material').upsert(up, { onConflict: 'turma_id,nivel_aula_id' });
        if(e) throw e;
      }
    } else if(desatualizada && jaDada){
      anota('info', rotulo + ': slide pai mudou, mas a turma já teve a aula; cópia anotada mantida.');
    }

    // Acesso: "qualquer pessoa com o link pode ver", como o material sempre
    // funcionou. Liberar por e-mail deixava de fora quem não tem conta Google
    // (Hotmail, Outlook, iCloud...). O link só chega ao aluno pelo sistema.
    if(copiaId && !opts.dry){
      const perms = (await drive(prof.email, 'GET', '/files/' + copiaId + '/permissions', null, { fields: 'permissions(id, role, type)' })).permissions || [];
      if(!perms.some(p => p.type === 'anyone' && p.role === 'reader')){
        try{
          await drive(prof.email, 'POST', '/files/' + copiaId + '/permissions', { type: 'anyone', role: 'reader' });
          anota('acesso', rotulo + ': link liberado (qualquer pessoa com o link pode ver).');
        }catch(e){ anota('erro', rotulo + ': não foi possível liberar o link (' + e.message + ').'); }
      }
    }
  }
}

/* ======================================================================
   GRAVAÇÕES DAS AULAS (Google Meet → pasta da turma)
   Para cada turma ativa com link do Meet cadastrado:
   1. Pasta "DYSE - <turma> - Gravações" na conta da professora base. Se a
      turma já tinha pasta (turmas.link_drive), usa a MESMA pasta e só
      renomeia para o padrão. A pasta fica "qualquer pessoa com o link pode
      ver" e o link vai para turmas.link_drive (o aluno vê na área dele).
   2. Pergunta ao Meet quais gravações saíram daquela sala (código do link
      fixo da turma) e move cada arquivo novo para a pasta. Se a gravação
      for de outra conta, cria um atalho na pasta e libera o link do arquivo.
   Cada gravação tratada fica em turma_gravacoes (não é movida duas vezes).
   Precisa: Google Meet API ativa no projeto e o escopo
   meetings.space.readonly na delegação do Admin. Seção 51 do schema.
   ====================================================================== */
const MEET = 'https://meet.googleapis.com/v2';
async function meet(subject, caminho, query){
  const url = new URL(MEET + caminho);
  Object.entries(query || {}).forEach(([k, v]) => url.searchParams.set(k, v));
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + await tokenGoogle(subject, SCOPE_MEET) } });
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error('Meet ' + caminho + ': ' + ((j.error && j.error.message) || r.status));
  return j;
}
const codigoMeet = link => { const m = /meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i.exec(link || ''); return m ? m[1].toLowerCase() : null; };
const idPastaDoLink = url => { const m = /\/folders\/([a-zA-Z0-9_-]{10,})/.exec(url || ''); return m ? m[1] : null; };
const nomePastaGravacoes = turma => 'DYSE - ' + turma.name + ' - Gravações';

async function sincronizarGravacoes(sb, opts, anota){
  const dominio = String(ADMIN_EMAIL || '').split('@')[1].toLowerCase();
  const { data: turmas, error } = await sb.from('turmas').select('id, name, link_meet, link_drive, gravacoes_pasta_id, arquivada').not('link_meet', 'is', null);
  if(error) throw error;
  for(const turma of (turmas || []).filter(t => !t.arquivada)){
    if(Date.now() - opts.inicio > 45000){ anota('info', 'Gravações: tempo da rodada esgotado, continua na próxima.'); return; }
    try{ await gravacoesDaTurma(sb, opts, anota, turma, dominio); }
    catch(e){ anota('erro', turma.name + ' · gravações: pulada (' + (e.message || String(e)) + ').'); }
  }
}

async function gravacoesDaTurma(sb, opts, anota, turma, dominio){
  const rotulo = turma.name + ' · gravações';
  const codigo = codigoMeet(turma.link_meet);
  if(!codigo){ anota('aviso', rotulo + ': link do Meet não reconhecido (' + turma.link_meet + ').'); return; }
  const { data: vinc } = await sb.from('teacher_turmas').select('teacher_id').eq('turma_id', turma.id);
  const ids = (vinc || []).map(v => v.teacher_id);
  const { data: profs } = ids.length ? await sb.from('profiles').select('id, email, full_name').in('id', ids) : { data: [] };
  const prof = (profs || []).find(p => String(p.email || '').toLowerCase().endsWith('@' + dominio));
  if(!prof){ anota('aviso', rotulo + ': sem professora com conta @' + dominio + ' — pulada.'); return; }

  // 1) O que o Meet gravou na sala da turma (usado também pra achar a pasta que a professora já usa)
  const { data: feitas } = await sb.from('turma_gravacoes').select('drive_arquivo_id, nome').eq('turma_id', turma.id);
  const jaFeitas = new Set((feitas || []).map(f => f.drive_arquivo_id));
  const registros = [];
  let pageToken = '';
  do{
    const j = await meet(prof.email, '/conferenceRecords', Object.assign({ filter: 'space.meeting_code = "' + codigo + '"', pageSize: '50' }, pageToken ? { pageToken } : {}));
    registros.push(...(j.conferenceRecords || []));
    pageToken = j.nextPageToken || '';
  } while(pageToken && registros.length < 300);
  const gravacoes = [];
  for(const reg of registros){
    if(Date.now() - opts.inicio > 45000) break;
    const gravs = (await meet(prof.email, '/' + reg.name + '/recordings')).recordings || [];
    for(const g of gravs){
      const fileId = g.driveDestination && g.driveDestination.file;
      if(fileId && g.state === 'FILE_GENERATED') gravacoes.push({ fileId, reg });
    }
  }

  // 2) Subpasta "Gravações" dentro de "DYSE - <turma>" (reaproveita a que já existe)
  let pasta = null;
  // O link colado na turma ("Links gravações") manda: se a gestão/professora
  // trocou por uma pasta que já existia, ela passa a ser a pasta da turma e o
  // conteúdo da pasta anterior criada pelo sistema vai pra lá.
  let pastaAtual = idPastaDoLink(turma.link_drive) || turma.gravacoes_pasta_id;
  const anterior = turma.gravacoes_pasta_id && turma.gravacoes_pasta_id !== pastaAtual ? turma.gravacoes_pasta_id : null;
  if(!pastaAtual){
    // Sem pasta cadastrada: se a professora já organizava as gravações numa
    // pasta própria (fora da "Meet Recordings"), reaproveita essa pasta.
    const contagem = {};
    for(const { fileId } of gravacoes.slice(0, 8)){
      try{
        const a = await drive(prof.email, 'GET', '/files/' + fileId, null, { fields: 'parents, owners(emailAddress)' });
        (a.parents || []).forEach(pid => { contagem[pid] = (contagem[pid] || 0) + 1; });
      }catch(e){}
    }
    for(const [pid] of Object.entries(contagem).sort((a, b) => b[1] - a[1])){
      try{
        const f = await drive(prof.email, 'GET', '/files/' + pid, null, { fields: 'id, name, parents, owners(emailAddress)' });
        const padraoMeet = /meet recordings|gravações do meet|^google meet$|^meu drive$|^my drive$/i.test(f.name || '') || !(f.parents && f.parents.length);
        const daProf = String((f.owners && f.owners[0] && f.owners[0].emailAddress) || '').toLowerCase() === String(prof.email).toLowerCase();
        if(!padraoMeet && daProf){ pastaAtual = f.id; anota('gravacao', rotulo + ': encontrei a pasta que a professora já usava ("' + f.name + '") e vou reaproveitar.'); }
      }catch(e){}
      break;
    }
  }
  if(pastaAtual){
    try{
      pasta = await drive(prof.email, 'GET', '/files/' + pastaAtual, null, { fields: 'id, name, webViewLink, trashed, parents, owners(emailAddress)' });
      if(pasta.trashed) pasta = null;
    }catch(e){
      // Só cria outra se a pasta não existe mais. Falha passageira do Google: tenta na próxima rodada.
      if(!/not found|404/i.test(e.message)){ anota('aviso', rotulo + ': não consegui abrir a pasta cadastrada (' + e.message + ') — tento de novo na próxima rodada.'); return; }
      anota('aviso', rotulo + ': a pasta cadastrada não existe mais — vou criar uma nova.');
    }
  }
  const est = opts.dry ? null : await estruturaTurma(opts, anota, prof, turma);
  if(!pasta){
    anota('gravacao', rotulo + ': subpasta "Gravações" criada em "DYSE - ' + turma.name + '".');
    if(opts.dry) return;
    pasta = (await acharOuCriarPasta(prof.email, 'Gravações', est.raiz)).pasta;
  } else {
    const dono = String((pasta.owners && pasta.owners[0] && pasta.owners[0].emailAddress) || '').toLowerCase();
    const dentro = est && (pasta.parents || []).includes(est.raiz);
    const podeMover = dono === String(prof.email).toLowerCase();
    const nomeFinal = (dentro || podeMover) ? 'Gravações' : nomePastaGravacoes(turma);
    if(opts.dry){ /* simulação: não descreve mudança de lugar */ }
    else if(!dentro && podeMover){
      anota('gravacao', rotulo + ': pasta "' + pasta.name + '" levada para dentro de "DYSE - ' + turma.name + '".');
      if(!opts.dry) await drive(prof.email, 'PATCH', '/files/' + pasta.id, {}, { addParents: est.raiz, removeParents: (pasta.parents || []).join(',') });
    } else if(!dentro){
      anota('aviso', rotulo + ': a pasta de gravações é de ' + (dono || 'outra conta') + ' e fica onde está.');
    }
    if(pasta.name !== nomeFinal){
      anota('gravacao', rotulo + ': pasta "' + pasta.name + '" renomeada para "' + nomeFinal + '".');
      if(!opts.dry){
        try{ await drive(prof.email, 'PATCH', '/files/' + pasta.id, { name: nomeFinal }); }
        catch(e){ anota('aviso', rotulo + ': não consegui renomear a pasta (' + e.message + ').'); }
      }
    }
  }
  const link = pasta.webViewLink || ('https://drive.google.com/drive/folders/' + pasta.id);
  if(!opts.dry){
    const perms = (await drive(prof.email, 'GET', '/files/' + pasta.id + '/permissions', null, { fields: 'permissions(id, role, type)' })).permissions || [];
    if(!perms.some(p => p.type === 'anyone' && p.role === 'reader')){
      try{
        await drive(prof.email, 'POST', '/files/' + pasta.id + '/permissions', { type: 'anyone', role: 'reader' });
        anota('acesso', rotulo + ': pasta liberada (qualquer pessoa com o link pode ver).');
      }catch(e){ anota('erro', rotulo + ': não foi possível liberar o link da pasta (' + e.message + ').'); }
    }
    if(turma.gravacoes_pasta_id !== pasta.id || turma.link_drive !== link){
      const { error: e } = await sb.from('turmas').update({ gravacoes_pasta_id: pasta.id, link_drive: link }).eq('id', turma.id);
      if(e) throw e;
      if(turma.link_drive !== link) anota('gravacao', rotulo + ': link da pasta publicado na área dos alunos.');
    }
  }


  // 3) Pasta anterior criada pelo sistema (antes de a turma apontar pra pasta certa): traz o conteúdo e manda pra lixeira se ficar vazia.
  if(anterior && !opts.dry && pasta && pasta.id !== anterior){
    try{
      const itens = await listarPasta(prof.email, anterior);
      for(const f of itens) await drive(prof.email, 'PATCH', '/files/' + f.id, {}, { addParents: pasta.id, removeParents: anterior });
      await drive(prof.email, 'PATCH', '/files/' + anterior, { trashed: true });
      anota('gravacao', rotulo + ': ' + itens.length + ' item(ns) trazidos da pasta duplicada, que foi para a lixeira.');
    }catch(e){ anota('aviso', rotulo + ': não consegui esvaziar a pasta duplicada (' + e.message + ').'); }
  }

  // 4) Gravações → pasta
  const nomesGravacoes = (feitas || []).map(f => f.nome).filter(Boolean);
  const origens = new Set();
  for(const { fileId, reg } of gravacoes){
    {
      if(jaFeitas.has(fileId)) continue;
      if(Date.now() - opts.inicio > 50000) return;
      const arq = await drive(prof.email, 'GET', '/files/' + fileId, null, { fields: 'id, name, parents, owners(emailAddress)' });
      const dono = String((arq.owners && arq.owners[0] && arq.owners[0].emailAddress) || '').toLowerCase();
      const dataAula = String(reg.startTime || '').slice(0, 10);
      nomesGravacoes.push(arq.name);
      (arq.parents || []).forEach(pid => { if(pid !== pasta.id) origens.add(pid); });
      if((arq.parents || []).includes(pasta.id)){ /* já está na pasta */ }
      else if(dono === String(prof.email).toLowerCase()){
        anota('gravacao', rotulo + ': gravação de ' + dataAula + ' movida para a pasta.');
        if(!opts.dry) await drive(prof.email, 'PATCH', '/files/' + fileId, {}, { addParents: pasta.id, removeParents: (arq.parents || []).join(',') });
      } else {
        anota('gravacao', rotulo + ': gravação de ' + dataAula + ' (de ' + (dono || 'outra conta') + ') ligada à pasta por atalho.');
        if(!opts.dry){
          if(dono.endsWith('@' + dominio)){
            try{ await drive(dono, 'POST', '/files/' + fileId + '/permissions', { type: 'anyone', role: 'reader' }); }
            catch(e){ anota('aviso', rotulo + ': não consegui liberar o link da gravação de ' + dataAula + ' (' + e.message + ').'); }
          }
          await drive(prof.email, 'POST', '/files', { name: arq.name, mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: fileId }, parents: [pasta.id] }, { fields: 'id' });
        }
      }
      if(!opts.dry){
        const { error: e } = await sb.from('turma_gravacoes').upsert({ drive_arquivo_id: fileId, turma_id: turma.id, conferencia: reg.name, gravada_em: reg.startTime || null, nome: arq.name }, { onConflict: 'drive_arquivo_id' });
        if(e) throw e;
      }
      jaFeitas.add(fileId);
    }
  }

  // 5) Nada da turma fica pra trás: pastas antigas da série do Meet (mesmo nome
  //    do evento) e arquivos soltos da série (gravações antigas, anotações do
  //    Gemini, chat) vão para Gravações; a pasta antiga, vazia, vai pra lixeira.
  if(!opts.dry && Date.now() - opts.inicio < 50000){
    try{ await consolidarGravacoes(sb, turma, prof, pasta.id, est, nomesGravacoes, origens, anota, rotulo); }
    catch(e){ anota('aviso', rotulo + ': não consegui terminar de juntar as gravações antigas (' + e.message + ') — continua na próxima rodada.'); }
  }
}

// "Saturday B1 - Livia (recurring) (2026-11-28 10:02 GMT-03:00) - Recording" → "Saturday B1 - Livia (recurring)"
const tituloDaSerie = nome => String(nome || '').replace(/\s*[(\-–]\s*\(?\d{4}[-\/]\d{2}[-\/]\d{2}.*$/, '').trim();
// "X (recurring)" e "X" são a mesma série (o Meet muda o nome quando o evento vira recorrente).
const baseDaSerie = t => String(t || '').replace(/\s*\((recurring|recorrente)\)\s*$/i, '').trim();
// Até onde procurar gravações soltas no Drive. 365 dias pra organizar o histórico agora;
// depois dá pra voltar pra 30 (variável GRAVACOES_JANELA_DIAS na Vercel).
const JANELA_DIAS = Number(process.env.GRAVACOES_JANELA_DIAS || 365);
const PASTA_PADRAO_MEET = /^(meet recordings|gravações do meet|gravacoes do meet|google meet|meu drive|my drive)$/i;

async function consolidarGravacoes(sb, turma, prof, destino, est, nomes, origens, anota, rotulo){
  // Título de evento usado por outra turma (ex.: "English Class") não serve pra identificar a turma.
  const { data: outras } = await sb.from('turma_gravacoes').select('nome, turma_id');
  const deOutras = new Set((outras || []).filter(o => o.turma_id !== turma.id).map(o => baseDaSerie(tituloDaSerie(o.nome))));
  const bases = [...new Set(nomes.map(n => baseDaSerie(tituloDaSerie(n))).filter(t => t.length >= 6 && !deOutras.has(t)))];
  const titulos = [...new Set(bases.flatMap(b => [b, b + ' (recurring)']))];
  const protegidas = new Set([destino, est && est.raiz, est && est.material].filter(Boolean));
  const pastas = new Map();
  // Pastas de onde as gravações saíram nesta rodada + pastas com o nome exato da série.
  for(const pid of origens){
    try{
      const f = await drive(prof.email, 'GET', '/files/' + pid, null, { fields: 'id, name, mimeType, parents, owners(emailAddress)' });
      pastas.set(f.id, f);
    }catch(e){}
  }
  for(const t of titulos){
    const r = await drive(prof.email, 'GET', '/files', null, {
      q: "mimeType = '" + FOLDER_MIME + "' and name = '" + aspas(t) + "' and 'me' in owners and trashed = false",
      fields: 'files(id, name, mimeType, parents, owners(emailAddress))'
    });
    (r.files || []).forEach(f => pastas.set(f.id, f));
  }
  let movidos = 0;
  for(const f of pastas.values()){
    if(protegidas.has(f.id) || f.mimeType !== FOLDER_MIME || PASTA_PADRAO_MEET.test(f.name || '') || !(f.parents && f.parents.length)) continue;
    if(String((f.owners && f.owners[0] && f.owners[0].emailAddress) || '').toLowerCase() !== String(prof.email).toLowerCase()) continue;
    const itens = await listarPasta(prof.email, f.id);
    for(const it of itens){ await drive(prof.email, 'PATCH', '/files/' + it.id, {}, { addParents: destino, removeParents: f.id }); movidos++; }
    await drive(prof.email, 'PATCH', '/files/' + f.id, { trashed: true });
    anota('gravacao', rotulo + ': pasta antiga "' + f.name + '" esvaziada (' + itens.length + ' item(ns) trazidos) e enviada para a lixeira.');
  }
  // Arquivos soltos da série (fora de qualquer pasta da série), ex.: na "Meet Recordings".
  const desde = new Date(Date.now() - JANELA_DIAS * 86400000).toISOString();
  for(const t of bases){
    const r = await drive(prof.email, 'GET', '/files', null, {
      q: "name contains '" + aspas(t) + "' and mimeType != '" + FOLDER_MIME + "' and 'me' in owners and trashed = false and createdTime > '" + desde + "'",
      fields: 'files(id, name, parents)', pageSize: '500'
    });
    const soltos = (r.files || []).filter(f => !(f.parents || []).includes(destino) && baseDaSerie(tituloDaSerie(f.name)) === t && tituloDaSerie(f.name) !== f.name);
    for(const f of soltos){ await drive(prof.email, 'PATCH', '/files/' + f.id, {}, { addParents: destino, removeParents: (f.parents || []).join(',') }); }
    if(soltos.length){ movidos += soltos.length; anota('gravacao', rotulo + ': ' + soltos.length + ' arquivo(s) antigos de "' + t + '" trazidos para Gravações.'); }
  }
  return movidos;
}

/* ======================================================================
   RESUMO DIÁRIO POR E-MAIL (?parte=resumo, agendado no pg_cron às 22h)
   Junta a auditoria do Drive de toda a escola (Reports API) e o que a
   sincronização registrou nas últimas 24h (material_drive_log) e manda pelo
   Gmail, como a própria conta (GOOGLE_ADMIN_EMAIL), para o Gustavo (Hotmail)
   e para o destinatário de sempre.
   Mensagens repetidas (o mesmo aviso a cada 15 min) viram uma linha só.
   Precisa do escopo https://www.googleapis.com/auth/gmail.send na delegação.
   Destinatário: RESUMO_EMAIL_PARA (opcional; padrão = GOOGLE_ADMIN_EMAIL).
   ====================================================================== */
const SCOPE_GMAIL = 'https://www.googleapis.com/auth/gmail.send';
// Destinatário fixo do resumo (pedido do Gustavo, dez/2026) + o de sempre.
const RESUMO_PARA_FIXO = 'gustavobonfim_1807@hotmail.com';

/* ---------- Auditoria do Drive da escola inteira (Admin SDK · Reports API) ----------
   Lê o registro de auditoria do Drive de TODAS as contas @doyouspeakenglish.com.br
   (quem criou, editou, renomeou, moveu, apagou, compartilhou...) das últimas 24h.
   Precisa: escopo https://www.googleapis.com/auth/admin.reports.audit.readonly na
   delegação, "Admin SDK API" ativa no projeto do Google Cloud e agir como um
   SUPER ADMIN (GOOGLE_REPORTS_ADMIN; padrão = conta da Letícia).
   Ações que o próprio sistema faz agindo como a professora aparecem no nome dela. */
const SCOPE_REPORTS = 'https://www.googleapis.com/auth/admin.reports.audit.readonly';
const REPORTS_ADMIN = process.env.GOOGLE_REPORTS_ADMIN || 'leticia@doyouspeakenglish.com.br';
const ACOES_DRIVE = {
  create: 'criou', upload: 'enviou (upload)', edit: 'editou', rename: 'renomeou', move: 'moveu',
  trash: 'mandou para a lixeira', untrash: 'restaurou da lixeira', delete: 'apagou definitivamente',
  copy: 'fez uma cópia de', download: 'baixou',
  change_user_access: 'alterou o compartilhamento de', change_document_access_scope: 'alterou o compartilhamento de',
  change_document_visibility: 'alterou a visibilidade de', change_acl_editors: 'alterou o compartilhamento de'
};
const TIPOS_DOC = {
  folder: 'a pasta', document: 'o documento', spreadsheet: 'a planilha', presentation: 'a apresentação',
  form: 'o formulário', pdf: 'o PDF', drawing: 'o desenho'
};

async function auditoriaDrive(desde){
  const token = await tokenGoogle(REPORTS_ADMIN, SCOPE_REPORTS);
  const eventos = [];
  let pageToken = '';
  let paginas = 0;
  do{
    const url = new URL('https://admin.googleapis.com/admin/reports/v1/activity/users/all/applications/drive');
    url.searchParams.set('startTime', desde);
    url.searchParams.set('maxResults', '1000');
    if(pageToken) url.searchParams.set('pageToken', pageToken);
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json().catch(() => ({}));
    if(!r.ok) throw new Error('Auditoria do Drive: ' + ((j.error && j.error.message) || r.status));
    for(const it of (j.items || [])){
      const quem = (it.actor && (it.actor.email || it.actor.profileId)) || 'desconhecido';
      for(const ev of (it.events || [])){
        if(!ACOES_DRIVE[ev.name]) continue; // ignora visualizações e afins
        const prm = {};
        for(const p of (ev.parameters || [])){
          prm[p.name] = p.value != null ? p.value : p.multiValue ? p.multiValue.join(', ') : p.boolValue != null ? String(p.boolValue) : '';
        }
        eventos.push({ quem, quando: it.id && it.id.time, acao: ev.name, prm });
      }
    }
    pageToken = j.nextPageToken || '';
  } while(pageToken && ++paginas < 10);
  return eventos;
}

function secaoAuditoria(eventos){
  const hora = t => new Date(t).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  const porPessoa = new Map();
  for(const e of eventos){
    const p = e.prm;
    const tipo = TIPOS_DOC[p.doc_type] || 'o arquivo';
    let txt = ACOES_DRIVE[e.acao] + ' ' + tipo + ' "' + (p.doc_title || p.doc_id || '?') + '"';
    if(e.acao === 'rename' && p.old_value) txt = 'renomeou ' + tipo + ' "' + p.old_value + '" para "' + (p.new_value || p.doc_title) + '"';
    if(e.acao === 'move') txt += (p.source_folder_title ? ' de "' + p.source_folder_title + '"' : '') + (p.destination_folder_title ? ' para "' + p.destination_folder_title + '"' : '');
    if((e.acao === 'create' || e.acao === 'upload' || e.acao === 'copy') && p.destination_folder_title) txt += ' em "' + p.destination_folder_title + '"';
    if(e.acao === 'change_user_access' && p.target_user) txt += ' (' + p.target_user + (p.new_value ? ': ' + p.new_value : '') + ')';
    if(p.owner && p.owner !== e.quem) txt += ' · dono: ' + p.owner;
    const lista = porPessoa.get(e.quem) || new Map();
    porPessoa.set(e.quem, lista);
    const ant = lista.get(txt);
    // Edições repetidas no mesmo arquivo viram uma linha só (com a quantidade e a última hora).
    if(ant){ ant.n++; if(e.quando > ant.ultimo) ant.ultimo = e.quando; if(e.quando < ant.primeiro) ant.primeiro = e.quando; }
    else lista.set(txt, { n: 1, primeiro: e.quando, ultimo: e.quando });
  }
  if(!porPessoa.size) return '<p style="font:14px Arial;color:#333;"><b>Nenhuma alteração no Drive da escola nas últimas 24h.</b></p>';
  const LIM = 80;
  return [...porPessoa.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([quem, lista]) => {
    const linhas = [...lista.entries()].sort((a, b) => String(a[1].primeiro).localeCompare(String(b[1].primeiro)));
    const vis = linhas.slice(0, LIM);
    return '<h3 style="font:600 15px Arial;color:#5b1a24;margin:18px 0 6px;">' + esc(quem) + ' (' + linhas.length + ')</h3>' +
      '<ul style="font:14px Arial;color:#333;margin:0;padding-left:20px;">' +
      vis.map(([t, v]) => '<li style="margin:3px 0;"><span style="color:#888;">' + hora(v.primeiro) +
        (v.n > 1 && hora(v.ultimo) !== hora(v.primeiro) ? '–' + hora(v.ultimo) : '') + '</span> ' + esc(t) +
        (v.n > 1 ? ' <span style="color:#888;">(' + v.n + 'x)</span>' : '') + '</li>').join('') +
      (linhas.length > LIM ? '<li style="color:#888;">… e mais ' + (linhas.length - LIM) + ' itens</li>' : '') +
      '</ul>';
  }).join('');
}
const GRUPOS_RESUMO = [
  ['base', 'Material base (pasta central)'], ['copia', 'Cópias das turmas'], ['pasta', 'Pastas das turmas'],
  ['gravacao', 'Gravações'], ['acesso', 'Acessos liberados'], ['aviso', 'Avisos'], ['erro', 'Erros']
];
const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function enviarResumoDiario(sb){
  const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { data: linhas, error } = await sb.from('material_drive_log').select('criado_em, tipo, mensagem').gte('criado_em', desde).order('criado_em', { ascending: true });
  if(error) throw error;
  const porTipo = {};
  for(const l of (linhas || [])){
    const g = (porTipo[l.tipo] = porTipo[l.tipo] || new Map());
    g.set(l.mensagem, (g.get(l.mensagem) || 0) + 1);
  }
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const total = (linhas || []).length;
  const secoes = GRUPOS_RESUMO.filter(([t]) => porTipo[t]).map(([t, titulo]) =>
    '<h3 style="font:600 15px Arial;color:' + (t === 'erro' ? '#b3261e' : t === 'aviso' ? '#8a5a00' : '#5b1a24') + ';margin:18px 0 6px;">' + titulo + ' (' + porTipo[t].size + ')</h3>' +
    '<ul style="font:14px Arial;color:#333;margin:0;padding-left:20px;">' +
    [...porTipo[t]].map(([m, n]) => '<li style="margin:3px 0;">' + esc(m) + (n > 1 ? ' <span style="color:#888;">(' + n + 'x)</span>' : '') + '</li>').join('') +
    '</ul>').join('');
  let auditoria, nAud = 0;
  try{
    const evs = await auditoriaDrive(desde);
    nAud = evs.length;
    auditoria = secaoAuditoria(evs);
  }catch(e){
    auditoria = '<p style="font:14px Arial;color:#b3261e;">Não foi possível ler a auditoria do Drive: ' + esc(e.message || e) + '</p>';
  }
  const titulo = t => '<h2 style="font:700 17px Arial;color:#5b1a24;margin:26px 0 4px;border-bottom:1px solid #eee;padding-bottom:4px;">' + t + '</h2>';
  const corpo = '<div style="max-width:680px;">' +
    '<p style="font:14px Arial;color:#333;">Olá! Este é o resumo automático das últimas 24 horas no Google Drive da DYSE.</p>' +
    titulo('Drive da escola: o que cada pessoa fez') +
    '<p style="font:12px Arial;color:#888;margin:0 0 6px;">Todas as contas @doyouspeakenglish.com.br (registro de auditoria do Google). Visualizações não entram. O que o sistema faz sozinho no Drive de uma professora aparece no nome dela.</p>' +
    auditoria +
    titulo('Sistema DYSE: material das turmas e gravações') +
    (secoes || '<p style="font:14px Arial;color:#333;"><b>Nenhuma mudança hoje.</b> Tudo em dia.</p>') +
    '<p style="font:12px Arial;color:#888;margin-top:22px;">Enviado automaticamente pelo sistema DYSE · doyouspeakenglish.com.br/gestao</p></div>';
  const para = [...new Set([RESUMO_PARA_FIXO, process.env.RESUMO_EMAIL_PARA || ADMIN_EMAIL])].join(', ');
  const assunto = 'DYSE · Resumo do dia ' + hoje + (total || nAud ? '' : ' — sem mudanças');
  const mime = [
    'From: Sistema DYSE <' + ADMIN_EMAIL + '>', 'To: ' + para,
    'Subject: =?UTF-8?B?' + Buffer.from(assunto).toString('base64') + '?=',
    'MIME-Version: 1.0', 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(corpo).toString('base64')
  ].join('\r\n');
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + await tokenGoogle(ADMIN_EMAIL, SCOPE_GMAIL), 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') })
  });
  const j = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error('Gmail: ' + ((j.error && j.error.message) || r.status));
  return { para, total, auditoria: nAud };
}

module.exports = async function handler(req, res){
  if(!SERVICE_ROLE_KEY){ res.status(500).json({ error: 'SUPABASE_SERVICE_ROLE_KEY não configurada.' }); return; }
  const sb = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

  // Quem pode chamar: o agendamento (segredo) ou alguém da gestão logado.
  let autorizado = !!(CRON_SECRET && req.headers['x-dyse-cron'] === CRON_SECRET);
  if(!autorizado){
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if(token){
      const { data: u } = await sb.auth.getUser(token);
      if(u && u.user){
        const { data: p } = await sb.from('profiles').select('role').eq('id', u.user.id).maybeSingle();
        // Mesma regra do public.is_admin(): a gestão entra com o papel "financeiro".
        autorizado = !!(p && ['admin', 'financeiro'].includes(String(p.role || '').trim().toLowerCase()));
      }
    }
  }
  if(!autorizado){ res.status(401).json({ error: 'Não autorizado.' }); return; }
  if(!SA_EMAIL || !SA_KEY || !ADMIN_EMAIL){
    res.status(500).json({ error: 'Integração com o Google Drive ainda não configurada (GOOGLE_SA_EMAIL, GOOGLE_SA_PRIVATE_KEY, GOOGLE_ADMIN_EMAIL). Veja o topo de api/material-drive.js.' });
    return;
  }
  const q = req.query || {};
  if(q.parte === 'resumo'){
    try{ res.status(200).json(Object.assign({ ok: true }, await enviarResumoDiario(sb))); }
    catch(e){ res.status(500).json({ error: String(e.message || e) }); }
    return;
  }
  const opts = { dry: q.dry === '1', materia: q.materia || null, inicio: Date.now() };
  try{
    // ?parte=material | gravacoes limita; o botão da matéria (materia=...) só faz o material.
    const log = q.parte === 'gravacoes' ? [] : await sincronizar(sb, opts);
    if(!opts.materia && q.parte !== 'material'){
      const anota = (tipo, msg) => log.push({ tipo, msg });
      try{ await sincronizarGravacoes(sb, opts, anota); }
      catch(e){ anota('erro', 'Gravações: ' + (e.message || String(e))); }
    }
    if(!opts.dry && log.some(l => l.tipo !== 'info')){
      await sb.from('material_drive_log').insert(log.filter(l => l.tipo !== 'info').map(l => ({ tipo: l.tipo, mensagem: l.msg })));
    }
    res.status(200).json({ ok: true, dry: opts.dry, log });
  }catch(e){
    console.error('material-drive', e);
    try{ await sb.from('material_drive_log').insert({ tipo: 'erro', mensagem: String(e.message || e).slice(0, 900) }); }catch(_){}
    res.status(500).json({ error: String(e.message || e) });
  }
};
