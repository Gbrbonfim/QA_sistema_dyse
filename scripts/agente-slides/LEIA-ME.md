# Agente diário dos slides (A1 BLACK)

Roda todo dia às 17h (horário de Brasília) como tarefa agendada do Claude.
Objetivo: quando o slide de uma aula da matéria `a1-black` (turmas **A1 | Black** e
**A1 | Black | Laura**) mudar, revisar as atividades daquela aula e corrigi-las
para continuarem seguindo o slide.

## Fontes

- Banco (Supabase, projeto `vnpjsjrqghttsagbssxx`):
  - `nivel_aulas` (materia_slug = 'a1-black'): número da aula, tópico e `material_url` (slide-modelo).
  - `turma_aula_material` + `turmas`: o slide de cada turma em cada aula (`material_url`, `atualizado_em`).
- Slides: Google Drive (ler com o conector do Google Drive, `read_file_content` pelo ID do link).
- Atividades: `atividades/praticas/a1-black/aula-NN/atividade_N.html` + entrada da aula em
  `atividades/praticas/catalogo.js` (bloco `'a1-black'`).
- Linha de base: `scripts/agente-slides/a1-black.json` (IDs dos slides e hash do texto de cada um).

## Passo a passo

1. Ler `nivel_aulas` e os slides das duas turmas (query abaixo) e comparar com `a1-black.json`.
   ```sql
   select na.numero, na.topico, substring(na.material_url from '/d/([^/]+)') nivel_deck,
     json_object_agg(t.name, substring(tam.material_url from '/d/([^/]+)'))
       filter (where t.name is not null) turma_decks
   from public.nivel_aulas na
   left join public.turma_aula_material tam on tam.nivel_aula_id = na.id and tam.material_url is not null
   left join public.turmas t on t.id = tam.turma_id
   where na.materia_slug = 'a1-black' and na.ativo
   group by 1, 2, 3 order by 1;
   ```
2. **Mudança de estrutura** (aula nova, aula removida, aulas renumeradas, slide trocado por
   outro arquivo): reorganizar as pastas `aula-NN` (com `git mv`), atualizar `aula: N` dentro
   de cada `DysePratica.iniciar`, os títulos (`· Aula N ·`, `Class 0N`) e o catálogo, para que
   o número da atividade bata com o número da aula no banco. Aula nova sem atividades: criar.
3. **Mudança de conteúdo**: para cada slide (modelo e das turmas), ler o texto, colapsar os
   espaços e calcular o sha256. Hash igual ao da linha de base = nada a fazer. Hash diferente:
   comparar o slide com as atividades daquela aula. Anotações feitas em aula (respostas
   digitadas, "Date:", feedback, "What Went Well") **não** são mudança de conteúdo. Mudança de
   conteúdo = exercício, vocabulário, diálogo, gramática ou tema novo/removido/alterado.
   Se o hash não tem linha de base ainda, só registrar.
4. Se houver mudança de conteúdo, **NÃO apagar nem reescrever as atividades antigas**. Criar
   atividades NOVAS para a aula, com números novos na mesma pasta e na mesma entrada do
   catálogo (ex.: as antigas são 1 a 10, as novas viram 11 a 20). As antigas continuam nos
   arquivos e no catálogo e, depois da aprovação do Gustavo, são marcadas no banco como
   substituídas (tabela `atividades_status`, seção 48: ativa = false, motivo = 'substituida',
   substituida_em = hoje, substituida_por = "Aula N, nº 11 a 20"). Assim elas somem para quem
   ainda não fez e quem já fez continua vendo o resultado. Na gestão, isso aparece em
   Material → atividades da matéria, com a etiqueta "Substituída em dd/mm". Regras das novas:
   - 10 atividades por aula (2 de cada: Escute e escolha, Monte a frase, Qual é a próxima
     fala?, Escute e grave, Make a Choice), mesmo formato dos arquivos existentes;
   - conteúdo SEMPRE alinhado ao slide, mas com frases novas (não copiar o exercício);
   - opções erradas nunca podem formar uma resposta também correta;
   - identidade visual da DYSE (não mexer no CSS/JS do motor);
   - nunca reproduzir letra de música do slide (usar só palavras soltas do vocabulário);
5. Rodar `python3 scripts/gerar-fila.py` (atualiza `atividades/praticas/audio/fila.json`; os
   áudios novos são gerados pelo servidor na primeira vez que tocam e pelo cron diário).
6. Conferir: `node -e "global.window={};require('./atividades/praticas/catalogo.js')"`
   e abrir cada atividade alterada num navegador headless sem erros de JavaScript.
7. Atualizar `a1-black.json` (IDs e hashes) e fazer commit (autor `Gbrbonfim
   <gustavobonfim_1807@hotmail.com>`, senão a Vercel não publica).
8. Publicar conforme a instrução da tarefa agendada e avisar o Gustavo do que mudou.

## Nunca

- Alterar o banco antes da aprovação. Depois de aprovado, a única escrita permitida é marcar as
  atividades antigas como substituídas em `atividades_status` (nada de alunos, notas ou liberações).
- Apagar atividade antiga.
- Publicar quando a verificação do passo 6 falhar.
