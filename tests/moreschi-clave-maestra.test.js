const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const conexion = require('../services/conexionMayorista');
const actividad = require('../services/actividadAccesos');
const circuito = require('../services/ivanCircuitoCliente');
const descuentos = require('../services/descuentoClienteIvan');

test('el acceso compartido conserva la identidad y la clave personal del cliente', async t => {
  const clave = 'M23-' + crypto.randomBytes(24).toString('base64url');
  let cifrada;
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  const cuit = '20111111112';
  const claves = new Map();
  t.mock.method(actividad,'registrarInicio',async () => {});
  t.mock.method(descuentos,'guardarDescuentoItems',() => {});
  t.mock.method(circuito,'contexto',async () => ({}));
  t.mock.method(conexion,'getConexionPorCodigo',async codigo => ({
    mayorista_id:codigo === 'm' ? 23 : 41,
    pool:{query:async (_,args)=>({rows:args[0] === cuit ? [{id_cliente:1,doc_cliente:cuit}]:[]})}
  }));
  t.mock.method(pool,'query',async (sql,args) => {
    if (sql.startsWith('SELECT cifrada')) return {rows:cifrada ? [{cifrada}] : []};
    if (sql.startsWith('INSERT INTO public.ivan_moreschi_clave_maestra')) { cifrada=args[0]; return {rowCount:1}; }
    if (sql.startsWith('SELECT id, activo')) return {rows:[{id:args[0]==='m'?23:41,activo:true,pedir_clave:true}]};
    if (sql.startsWith('SELECT clave FROM')) return {rows:claves.has(args[0])?[{clave:claves.get(args[0])}]:[]};
    if (sql.startsWith('INSERT INTO claves_clientes')) {claves.set(args[0],args[2]);return {rows:[]};}
    if (sql.startsWith('SELECT descuento_1')) return {rows:[]};
    if (sql.startsWith('SELECT 1 FROM mayoristas WHERE id=23')) return {rowCount:1};
    throw Error('Consulta inesperada en prueba local');
  });
  const app=express();
  app.use(express.json());
  app.use('/auth',require('../routes/auth'));
  const server=await new Promise(ok=>{const s=app.listen(0,'127.0.0.1',()=>ok(s))});
  t.after(()=>new Promise(ok=>server.close(ok)));
  const base='http://127.0.0.1:'+server.address().port+'/auth';
  const entrar=async (codigo,password,doc=cuit,usar_maestra=false) => {
    const r=await fetch(base+'/login-cliente',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({codigo,cuit:doc,clave:password,usar_maestra})});
    return {status:r.status,datos:await r.json()};
  };
  const consultar=token=>fetch(base+'/moreschi/clave-maestra',{headers:{Authorization:'Bearer '+token}});
  const tokenNegocio=id=>jwt.sign({id,email:'usuario@example.invalid'},process.env.JWT_SECRET,{expiresIn:'1h'});
  const guardar=(token,valor)=>fetch(base+'/moreschi/clave-maestra',{method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({clave:valor})});
  assert.equal((await guardar(tokenNegocio(41),clave)).status,403);
  assert.equal((await guardar(tokenNegocio(23),'corta')).status,400);
  assert.equal((await guardar(tokenNegocio(23),clave)).status,204);
  assert.equal(cifrada.includes(Buffer.from(clave)),false);
  assert.equal((await entrar('m','equivocada',cuit,true)).status,401);
  const master=await entrar('m',clave,cuit,true);
  assert.equal(master.status,200);
  assert.equal(claves.size,0);
  const identidad=jwt.verify(master.datos.token,process.env.JWT_SECRET);
  assert.equal(identidad.tipo,'cliente');assert.equal(identidad.mayorista_id,23);assert.equal(identidad.cuit,cuit);
  assert.equal(identidad.viajante,undefined);
  assert.equal((await consultar(master.datos.token)).status,403);
  assert.equal((await entrar('otro',clave,cuit,true)).status,401);
  assert.equal((await entrar('m',clave,'inactivo')).status,401);
  assert.equal((await entrar('m','')).datos.primera_vez,true);
  assert.equal((await entrar('m','personal')).status,200);
  const guardada=claves.get('m');
  assert.equal((await entrar('m',clave)).status,200);
  assert.equal(claves.get('m'),guardada);
  assert.equal((await entrar('m','personal')).status,200);
  assert.equal((await entrar('otro','personal-otro')).status,200);
  assert.equal((await entrar('otro',clave)).status,401);
  assert.equal((await entrar('otro','personal-otro')).status,200);
  const mayorista=id=>jwt.sign({id,email:'usuario@example.invalid'},process.env.JWT_SECRET,{expiresIn:'1h'});
  assert.equal((await consultar(mayorista(41))).status,403);
  assert.equal((await (await consultar(mayorista(23))).json()).clave,clave);
  assert.equal((await guardar(master.datos.token,'clave alternativa de prueba')).status,403);
  assert.equal((await guardar(tokenNegocio(23),'clave alternativa de prueba')).status,204);
  assert.equal((await entrar('m','clave alternativa de prueba')).status,200);
  assert.equal((await entrar('m',clave)).status,401);
  assert.equal((await entrar('m','personal')).status,200);
});
