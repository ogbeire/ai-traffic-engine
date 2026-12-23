require('dotenv').config();
const express = require('express');
const cors = require('cors');
const OpenAI = require('openai');
const cron = require('node-cron');
const basicAuth = require('express-basic-auth');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const authMiddleware = basicAuth({
  users: { [process.env.ADMIN_USER || 'admin']: process.env.ADMIN_PASS || 'admin123' },
  challenge: true,
  realm: 'AI Traffic Engine Admin'
});

app.use('/admin.html', authMiddleware);
app.use('/api', authMiddleware);
app.use(express.static('public'));

async function processNextKeyword() {
  const { data: queueItem, error } = await supabase
    .from('keyword_queue')
    .select('*')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  if (error || !queueItem) return null;

  const { data: existingPages } = await supabase
    .from('seo_pages')
    .select('slug, title')
    .limit(12);

  const internalLinksContext = existingPages && existingPages.length > 0
    ? existingPages.map(p => `- Título: "${p.title}" | URL: /p/${p.slug}`).join('\n')
    : 'Aún no hay páginas previas.';

  const prompt = `
    Actúa como un arquitecto de SEO Programático y AI Optimization (AIO).
    Redacta una guía definitiva optimizada para capturar tráfico orgánico desde Google y motores de IA.
    - Palabra clave principal: "${queueItem.keyword}"
    - Nicho: "${queueItem.niche || 'General'}"
    - Enlace de conversión principal (CTA): "${queueItem.target_url || '#'}"
    
    Páginas internas disponibles en nuestro sitio para enlazar:
    ${internalLinksContext}

    Instrucciones estrictas:
    1. Incluye de 1 a 3 enlaces internos naturales (<a href="/p/slug">Texto</a>) usando la lista proporcionada si son relevantes.
    2. Incluye un botón o llamada a la acción destacada hacia "${queueItem.target_url}" con rel="nofollow sponsored" y target="_blank".
    3. Estructura el contenido con <h2>, <h3>, listas <ul>/<li> y una sección de Preguntas Frecuentes (FAQ) al final.

    Devuelve ÚNICAMENTE un JSON válido:
    {
      "slug": "slug-unico-sin-acentos-ni-espacios",
      "title": "Título SEO magnético (máx 60 caracteres)",
      "metaDescription": "Meta descripción persuasiva (máx 155 caracteres)",
      "keywords": ["kw1", "kw2", "kw3", "kw4", "kw5"],
      "contentHtml": "HTML completo del artículo"
    }
  `;

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' }
    });

    const pageData = JSON.parse(completion.choices[0].message.content);
    const uniqueSlug = `${pageData.slug}-${Date.now().toString().slice(-4)}`;

    const { data: insertedPage, error: insertError } = await supabase
      .from('seo_pages')
      .insert([{
        slug: uniqueSlug,
        title: pageData.title,
        meta_description: pageData.metaDescription,
        keywords: pageData.keywords,
        content_html: pageData.contentHtml,
        niche: queueItem.niche || 'General'
      }])
      .select()
      .single();

    if (insertError) throw insertError;

    await supabase
      .from('keyword_queue')
      .update({ status: 'published' })
      .eq('id', queueItem.id);

    return insertedPage;
  } catch (err) {
    console.error('Error:', err);
    await supabase
      .from('keyword_queue')
      .update({ status: 'failed' })
      .eq('id', queueItem.id);
    return null;
  }
}

cron.schedule('0 */2 * * *', async () => {
  await processNextKeyword();
});

app.post('/api/research-keywords', async (req, res) => {
  const { seedTopic, niche, targetUrl, count = 15 } = req.body;
  if (!seedTopic) return res.status(400).json({ error: 'Falta el tema semilla.' });

  const prompt = `
    Genera exactamente ${count} palabras clave de cola larga (long-tail keywords) con alta intención de compra o resolución de problemas sobre: "${seedTopic}".
    Deben ser búsquedas reales que las personas escriben en Google o ChatGPT.
    Devuelve SOLO un JSON con el formato: { "keywords": ["kw 1", "kw 2", ...] }
  `;

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' }
    });

    const { keywords } = JSON.parse(completion.choices[0].message.content);
    const rows = keywords.map(kw => ({
      keyword: kw,
      niche: niche || seedTopic,
      target_url: targetUrl || '#',
      status: 'pending'
    }));

    const { error } = await supabase
      .from('keyword_queue')
      .upsert(rows, { onConflict: 'keyword', ignoreDuplicates: true });

    if (error) throw error;
    res.json({ success: true, added: rows.length, keywords });
  } catch (err) {
    res.status(500).json({ error: 'Error investigando palabras clave.' });
  }
});

app.post('/api/run-now', async (req, res) => {
  const page = await processNextKeyword();
  if (!page) return res.status(404).json({ error: 'No hay palabras clave pendientes.' });
  res.json({ success: true, page });
});

app.get('/api/dashboard', async (req, res) => {
  const { data: pages } = await supabase
    .from('seo_pages')
    .select('id, slug, title, meta_description, keywords, niche, created_at')
    .order('created_at', { ascending: false })
    .limit(50);

  const { count: pendingCount } = await supabase
    .from('keyword_queue')
    .select('*', { count: 'exact', head: true })
    .eq('status', 'pending');

  res.json({ pages: pages || [], pendingCount: pendingCount || 0 });
});

app.get('/', async (req, res) => {
  const { data: pages } = await supabase
    .from('seo_pages')
    .select('slug, title, meta_description, niche, created_at')
    .order('created_at', { ascending: false })
    .limit(60);

  const allPages = pages || [];
  const niches = [...new Set(allPages.map(p => p.niche).filter(Boolean))];

  const filterButtons = niches.map(n => `
    <button onclick="filterByNiche('${n}')" class="px-3 py-1.5 rounded-full text-xs font-medium bg-slate-200 text-slate-700 hover:bg-emerald-600 hover:text-white transition cursor-pointer">
      ${n}
    </button>
  `).join('');

  const cardsHtml = allPages.map(p => `
    <article data-niche="${p.niche || 'General'}" data-search="${(p.title + ' ' + p.meta_description).toLowerCase()}"
      class="article-card bg-white border border-slate-200 rounded-xl p-6 hover:shadow-md transition flex flex-col justify-between">
      <div>
        <span class="text-xs font-bold uppercase tracking-wider text-emerald-600">${p.niche || 'Guía'}</span>
        <h2 class="text-xl font-bold text-slate-900 mt-2 mb-2 leading-snug">
          <a href="/p/${p.slug}" class="hover:text-emerald-600 transition">${p.title}</a>
        </h2>
        <p class="text-slate-600 text-sm mb-4">${p.meta_description}</p>
      </div>
      <a href="/p/${p.slug}" class="text-sm font-semibold text-emerald-600 hover:underline inline-flex items-center">
        Leer guía completa →
      </a>
    </article>
  `).join('');

  res.send(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Centro de Guías, Comparativas y Recomendaciones</title>
      <meta name="description" content="Explora nuestras guías detalladas, análisis y recomendaciones prácticas actualizadas diariamente.">
      <script src="https://tailwindcss.com"></script>
    </head>
    <body class="bg-slate-50 text-slate-900 font-sans antialiased">
      <header class="bg-white border-b border-slate-200 py-10 px-6">
        <div class="max-w-5xl mx-auto">
          <div class="flex justify-between items-center mb-6">
            <div>
              <h1 class="text-3xl md:text-4xl font-extrabold text-slate-900">Centro de Guías y Recursos</h1>
              <p class="text-slate-500 text-sm mt-1">Análisis detallados y soluciones prácticas actualizadas diariamente</p>
            </div>
            <a href="/sitemap.xml" class="text-xs text-slate-400 hover:text-slate-600">Sitemap XML</a>
          </div>
          <div class="space-y-4">
            <input type="text" id="searchInput" onkeyup="filterArticles()" placeholder="Buscar guías, productos o soluciones..."
              class="w-full max-w-md bg-slate-100 border border-slate-300 rounded-lg px-4 py-2.5 text-sm focus:bg-white focus:border-emerald-500 outline-none">
            <div class="flex flex-wrap gap-2">
              <button onclick="filterByNiche('ALL')" class="px-3 py-1.5 rounded-full text-xs font-medium bg-emerald-600 text-white cursor-pointer">Todas</button>
              ${filterButtons}
            </div>
          </div>
        </div>
      </header>
      <main class="max-w-5xl mx-auto px-6 py-12">
        <div id="articlesGrid" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          ${cardsHtml || '<p class="text-slate-500">Próximamente nuevas guías...</p>'}
        </div>
      </main>
      <script>
        let currentNiche = 'ALL';
        function filterByNiche(niche) { currentNiche = niche; filterArticles(); }
        function filterArticles() {
          const query = document.getElementById('searchInput').value.toLowerCase();
          document.querySelectorAll('.article-card').forEach(card => {
            const matchesNiche = currentNiche === 'ALL' || card.dataset.niche === currentNiche;
            const matchesText = card.dataset.search.includes(query);
            card.style.display = (matchesNiche && matchesText) ? 'flex' : 'none';
          });
        }
      </script>
    </body>
    </html>
  `);
});

app.get('/p/:slug', async (req, res) => {
