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
`EMAIL_VERIFICATION_REQUIRED=true` si el entorno prueba el envío de correo.

Ejecutá `pnpm test` con un PostgreSQL local. Las pruebas comprueban autenticación,
roles vigentes, escrituras desde el navegador, privacidad de catálogos,
diagnóstico restringido y renovación concurrente. Ejecutá `pnpm audit --prod`
sobre el lockfile de la versión a evaluar. Consultá el repositorio
[GarrSYS](https://github.com/lautaro-peralta/garrsys) para el canal de reporte y la
revisión de seguridad y privacidad de la entrega.
