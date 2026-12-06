const crypto = require('crypto');
const pool = require('../db');

// La derivación separa la clave de cifrado de la usada para firmar sesiones.
function llave() {
  return crypto.createHmac('sha256', process.env.JWT_SECRET).update('ivan/moreschi/clave-compartida/v1').digest();
}
async function leer() {
  const {rows} = await pool.query('SELECT cifrada FROM public.ivan_moreschi_clave_maestra WHERE mayorista_id=23');
  if (!rows.length) return null;
  const bytes = rows[0].cifrada;
  const cipher = crypto.createDecipheriv('aes-256-gcm', llave(), bytes.subarray(0,12));
  cipher.setAuthTag(bytes.subarray(12,28));
  return Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString('utf8');
}
async function coincide(valor) {
  if (typeof valor !== 'string' || !valor || valor.length > 128) return false;
  const actual = await leer();
  const digest = s => crypto.createHash('sha256').update(s).digest();
  return actual !== null && crypto.timingSafeEqual(digest(actual),digest(valor));
}
async function mostrar(req,res) {
  res.set('Cache-Control','no-store');
  try {
    const clave = await leer();
    return clave ? res.json({clave}) : res.status(409).json({mensaje:'Todavía no se guardó una clave maestra.'});
  } catch { return res.sendStatus(503); }
}
async function guardar(req,res) {
  res.set('Cache-Control','no-store');
  const valor = req.body?.clave;
  if (typeof valor !== 'string' || valor.trim().length < 12 || valor.length > 128) {
    return res.status(400).json({mensaje:'Elegí una clave de entre 12 y 128 caracteres.'});
  }
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm',llave(),iv);
    const texto = Buffer.concat([cipher.update(valor,'utf8'),cipher.final()]);
    const bytes = Buffer.concat([iv,cipher.getAuthTag(),texto]);
    await pool.query('INSERT INTO public.ivan_moreschi_clave_maestra (mayorista_id,cifrada) VALUES (23,$1) ON CONFLICT (mayorista_id) DO UPDATE SET cifrada=EXCLUDED.cifrada',[bytes]);
    return res.sendStatus(204);
  } catch { return res.sendStatus(503); }
}
module.exports = { coincide, mostrar, guardar };
