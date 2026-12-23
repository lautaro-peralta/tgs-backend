# Seguridad de TGS Backend

## Sesión y permisos

- Argon2 protege las contraseñas. El JWT de acceso dura 15 minutos y el token de renovación dura siete días.
- Los tokens se entregan en cookies HttpOnly con SameSite=Strict y, en producción, Secure. La API almacena un hash del token de renovación.
- La rotación revoca el token anterior y guarda el nuevo en una transacción PostgreSQL con bloqueo de fila. Solo una solicitud puede rotar el mismo token.
- El middleware verifica la firma del JWT y consulta los roles y el estado actuales en la base. Un cambio de rol se aplica en la siguiente solicitud.
- El catálogo público omite la relación con distribuidores. Las rutas de gestión comprueban el rol y las mutaciones hechas por un distribuidor requieren que el producto esté asociado con ese distribuidor.

## Navegador y exposición

- Configurá `ALLOWED_ORIGINS` con los orígenes exactos de la web. Para escrituras desde un navegador, la API comprueba `Origin`, o el origen de `Referer` cuando no hay `Origin`. Las respuestas de API incluyen `Cache-Control: no-store`.
- En producción, con `ENABLE_RATE_LIMITING=true`, se limitan los intentos fallidos de login, las solicitudes de registro y correo, las escrituras administrativas y el tráfico general. Los contadores son locales a cada instancia.
- El endpoint básico de salud queda disponible para monitoreo. Los detalles operativos, diagnósticos de correo y operaciones de administración requieren una sesión administrativa.
- Los logs generales usan el identificador de solicitud y la plantilla de ruta. No vuelcan cuerpos, parámetros ni URL con tokens o datos personales.
- Las imágenes de catálogo admiten JPEG, PNG y WebP de hasta 4 MB. Se comprueban el tipo declarado, la firma inicial del archivo y los permisos sobre el producto.

## Configuración de una evaluación

Usá un PostgreSQL aislado poblado con los datos ficticios del repositorio. Las
credenciales documentadas del seed sirven para pruebas locales. El entorno
acordado para una evaluación debe usar credenciales propias y excluir datos
personales reales. Configurá `JWT_SECRET` con un secreto aleatorio y
`EMAIL_VERIFICATION_REQUIRED=true` en producción.

Ejecutá `pnpm test` con un PostgreSQL local. Las pruebas comprueban autenticación,
roles vigentes, escrituras desde el navegador, privacidad de catálogos,
diagnóstico restringido y renovación concurrente. Ejecutá `pnpm audit --prod`
sobre el lockfile de la versión a evaluar. Consultá el repositorio
[GarrSYS](https://github.com/lautaro-peralta/garrsys) para el canal de reporte y la
revisión de seguridad y privacidad de la entrega.

## Permisos de venta

La lista, búsqueda, detalle y resumen aplican el mismo alcance. Un administrador
ve todas las ventas. Un socio con perfil vinculado ve el conjunto para su revisión
mensual. Si el socio también es autoridad o distribuidor, se aplica el alcance
operativo. Un perfil operativo faltante deniega el acceso. La compra personal
usa la identidad de la sesión. Solo el administrador o el distribuidor de la venta
pueden operar para otro cliente.

La tienda envía `distributorId` con el `publicId` del catálogo. Para gestión y
compatibilidad se admite `distributorDni` como alternativa. El servidor exige
una oferta por producto, toma el precio de esa oferta, hereda el precio base si
es nulo y valida el total antes de comprometer stock y comisiones.

## Actualización de una base existente

1. Respaldá la base y probá la restauración en un entorno aislado. Pausá las
   escrituras y la emisión de enlaces durante el cambio.
2. Comprobá que los importes admitan centavos. Si la instalación antigua
   todavía usa enteros, probá primero `scripts/migrate-money-columns.sql`
   sobre la copia restaurada. Revisá además `sale_details.subtotal`.
   Comprobá los vínculos de personal con el procedimiento de abajo.
   Aplicá en orden los scripts SQL `add-distributor-price.sql`,
   `add-auth-recovery.sql` y `harden-email-verification.sql` en `scripts/`.
   El último vincula solicitudes heredadas válidas con su cuenta y sustituye
   los tokens legibles por sus hashes. La versión anterior no reconoce esos hashes.
3. Desplegá con los [controles de producción](03-ENVIRONMENT-CONFIG.md), verificá
   inicio, renovación, permisos, correo y cierre de sesión. Reanudá el tráfico
   tras comprobar que los clientes utilizan la nueva versión. Para revertir
   el cambio, restaurá la versión compatible y el respaldo antes de aceptar
   nuevas escrituras.
4. El recolector diario depura sesiones y solicitudes vencidas. Solo elimina
   altas pendientes marcadas explícitamente, sin actividad ni perfil, tras
   siete días con verificación obligatoria. Las cuentas previas se conservan.
   Configurá acceso, rotación y retención de la salida estándar en el proveedor.

## Conciliación opcional de distribuidores

El script `scripts/link-verified-distributors.sql` devuelve los conteos de
fichas aptas y vinculadas. Sin un número aprobado solo contabiliza. Requiere
una cuenta activa, rol de distribuidor, verificación de perfil y correo, DNI
y correo coincidentes, vínculo ausente en ambos lados y correspondencia única.
Nunca cambia roles ni reemplaza una asociación existente.

En una ventana de mantenimiento, revisá los candidatos con el responsable
antes de habilitar cualquier vínculo. El siguiente ejemplo de psql se ejecuta
desde el repositorio y solo cuenta los candidatos por defecto. Para aplicar,
el responsable debe fijar el número autorizado con `SET LOCAL
garrsys.approved_distributor_count` dentro de la misma transacción antes de
incluir el archivo. Verificá el resultado antes de confirmar. Si el número de
coincidencias difiere del aprobado, el script no vincula ninguna ficha.

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
LOCK TABLE users, persons, distributors IN SHARE ROW EXCLUSIVE MODE;
\i scripts/link-verified-distributors.sql
ROLLBACK;
```
