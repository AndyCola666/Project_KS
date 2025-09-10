const { app, BrowserWindow, ipcMain, dialog, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const mm = require('music-metadata');
const Database = require('better-sqlite3');

if (require('electron-squirrel-startup')) {
  app.quit();
}

// Determinar ruta de la base de datos
const dev = !app.isPackaged;
const dbDir = dev
  ? path.join(__dirname, 'src', 'data')       // Desarrollo
  : app.getPath('userData');                  // Producción empaquetada

if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

const dbPath = path.join(dbDir, 'videos.sqlite');
const db = new Database(dbPath);

// Crear tablas si no existen
db.exec(`
  CREATE TABLE IF NOT EXISTS artistas (
    id INTEGER PRIMARY KEY,
    nombre TEXT UNIQUE
  );

  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY,
    ruta TEXT UNIQUE,
    titulo TEXT,
    artista_id INTEGER,
    album TEXT,
    genero TEXT,
    decada TEXT,
    FOREIGN KEY (artista_id) REFERENCES artistas(id)
  );

  CREATE TABLE IF NOT EXISTS administradores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL
  );
`);

// Crear admin por defecto si no existe
const adminPorDefecto = db.prepare('SELECT * FROM administradores WHERE usuario = ?').get('admin');
if (!adminPorDefecto) {
  db.prepare('INSERT INTO administradores (usuario, password) VALUES (?, ?)').run('admin', 'admin');
}

// Función para obtener archivos recursivamente
function obtenerArchivosRecursivos(carpeta, extensiones = ['.mp4', '.mkv', '.avi', '.mov']) {
  let archivos = [];
  const items = fs.readdirSync(carpeta, { withFileTypes: true });
  for (const item of items) {
    const rutaCompleta = path.join(carpeta, item.name);
    if (item.isDirectory()) {
      archivos = archivos.concat(obtenerArchivosRecursivos(rutaCompleta, extensiones));
    } else if (item.isFile() && extensiones.includes(path.extname(item.name).toLowerCase())) {
      archivos.push(rutaCompleta);
    }
  }
  return archivos;
}

// Función para obtener una imagen aleatoria de un artista
function buscarImagenAleatoriaDesdeCarpeta(carpetaImagenes, nombreArtista) {
  const carpetaArtista = path.join(carpetaImagenes, nombreArtista);
  if (!fs.existsSync(carpetaArtista)) return null;

  const imagenes = fs.readdirSync(carpetaArtista).filter(img => {
    return ['.jpg', '.jpeg', '.png', '.webp', '.avif'].includes(path.extname(img).toLowerCase());
  });

  if (imagenes.length === 0) return null;

  const imagen = imagenes[Math.floor(Math.random() * imagenes.length)];
  return path.join(carpetaArtista, imagen);
}

// Función para escanear carpeta de karaoke y actualizar base de datos
async function escanearCarpeta(carpetaRaiz) {
  const carpetaVideos = path.join(carpetaRaiz, 'Artistas');
  const carpetaImagenes = path.join(carpetaRaiz, 'carpeta_imagenes');
  const videos = obtenerArchivosRecursivos(carpetaVideos);

  for (const ruta of videos) {
    try {
      const metadata = await mm.parseFile(ruta);
      const common = metadata.common;
      const nombreArtista = common.artist || 'Desconocido';

      let artista = db.prepare('SELECT id FROM artistas WHERE nombre = ?').get(nombreArtista);
      let artistaId = artista ? artista.id : db.prepare('INSERT INTO artistas (nombre) VALUES (?)').run(nombreArtista).lastInsertRowid;

      db.prepare(`
        INSERT INTO videos (ruta, titulo, artista_id, album, genero, decada)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(ruta) DO UPDATE SET
          titulo=excluded.titulo,
          artista_id=excluded.artista_id,
          album=excluded.album,
          genero=excluded.genero,
          decada=excluded.decada
      `).run(
        ruta,
        common.title || path.basename(ruta),
        artistaId,
        common.album || '',
        common.genre ? common.genre[0] : '',
        common.year ? String(common.year) : ''
      );

    } catch {
      db.prepare(`
        INSERT INTO videos (ruta, titulo)
        VALUES (?, ?)
        ON CONFLICT(ruta) DO NOTHING
      `).run(ruta, path.basename(ruta));
    }
  }

  const resultados = db.prepare(`
    SELECT v.*, a.nombre AS artista
    FROM videos v
    LEFT JOIN artistas a ON v.artista_id = a.id
  `).all();

  return resultados.map(video => {
    video.imagen = buscarImagenAleatoriaDesdeCarpeta(carpetaImagenes, video.artista) || null;
    return video;
  });
}

// Crear ventana principal
function createWindow() {
  const win = new BrowserWindow({
    width: 900,
    height: 600,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js')
    }
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
}

// Registro de atajo para abrir DevTools
app.whenReady().then(() => {
  globalShortcut.register('CommandOrControl+Shift+I', () => {
    const focusedWindow = BrowserWindow.getFocusedWindow();
    if (focusedWindow) focusedWindow.webContents.toggleDevTools();
  });
  createWindow();
});

// IPC handlers
ipcMain.handle('seleccionar-carpeta', async () => {
  const resultado = await dialog.showOpenDialog({ properties: ['openDirectory'] });
  if (resultado.canceled || resultado.filePaths.length === 0) return { ruta: null, videos: [] };
  const rutaCarpeta = resultado.filePaths[0];
  const videos = await escanearCarpeta(rutaCarpeta);
  return { ruta: rutaCarpeta, videos };
});

ipcMain.handle('actualizar-base', async (_, rutaCarpeta) => {
  if (!rutaCarpeta || !fs.existsSync(rutaCarpeta)) return [];
  return await escanearCarpeta(rutaCarpeta);
});

// Admin
ipcMain.handle('admin-login', (event, usuario, password) => {
  const row = db.prepare('SELECT * FROM administradores WHERE usuario = ? AND password = ?').get(usuario, password);
  return row ? { ok: true, admin: { id: row.id, usuario: row.usuario } } : { ok: false, error: 'Usuario o contraseña incorrectos.' };
});

ipcMain.handle('admin-listar', () => db.prepare('SELECT id, usuario FROM administradores').all());
ipcMain.handle('admin-agregar', (event, usuario, password) => {
  try { db.prepare('INSERT INTO administradores (usuario, password) VALUES (?, ?)').run(usuario, password); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('admin-editar', (event, id, nuevoUsuario, nuevaPassword) => {
  try {
    let artista_id = null;
    db.prepare('UPDATE administradores SET usuario = ?, password = ? WHERE id = ?').run(nuevoUsuario, nuevaPassword, id);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('admin-eliminar', (event, id) => {
  try { db.prepare('DELETE FROM administradores WHERE id = ?').run(id); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// Videos
ipcMain.handle('videos-listar', () => db.prepare(`
  SELECT videos.*, artistas.nombre as artista
  FROM videos
  LEFT JOIN artistas ON videos.artista_id = artistas.id
`).all());

ipcMain.handle('video-editar-metadatos', (event, id, datos) => {
  let artista_id = null;
  if (datos.artista && datos.artista.trim() !== '') {
    let artista = db.prepare('SELECT id FROM artistas WHERE nombre = ?').get(datos.artista.trim());
    if (!artista) {
      const info = db.prepare('INSERT INTO artistas (nombre) VALUES (?)').run(datos.artista.trim());
      artista_id = info.lastInsertRowid;
    } else {
      artista_id = artista.id;
    }
  } else {
    const video = db.prepare('SELECT artista_id FROM videos WHERE id = ?').get(id);
    artista_id = video ? video.artista_id : null;
  }

  db.prepare(`
    UPDATE videos SET 
      titulo = ?, 
      artista_id = ?, 
      album = ?, 
      genero = ?, 
      decada = ?
    WHERE id = ?
  `).run(
    datos.titulo,
    artista_id,
    datos.album,
    datos.genero,
    datos.decada,
    id
  );

  return { ok: true };
});
