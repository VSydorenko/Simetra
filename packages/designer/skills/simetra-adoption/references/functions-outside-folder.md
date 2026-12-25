# Functions outside the folder

A live database may hold functions that the metadata folder does not have. No
role that runs SQL of the folder, except an external role, may execute one: the
platform and request roles, the identity provider login, the owners of tables,
views and functions of the adopted schemas, and the applying role. A range or
an operator with an estimator may not call one either, because Postgres runs
those functions without an `EXECUTE` check. A cast may not call one whoever
holds `EXECUTE`, because Postgres does not check it everywhere. Extension
members are allowed.

The code is `plan.foreign-function-executable`. `introspect` reports it as a
warning and still writes the folder; `plan` and `apply` refuse. The diagnostic
lists every object, the role and the source of its right, and prints the
commands. The platform changes nothing itself: another program may depend on
the right.

| Case | Way out |
| --- | --- |
| a function the compiler accepts: `LANGUAGE sql` or `plpgsql`, only allowed statements in the body | move it into the folder |
| right through `PUBLIC` | first `GRANT EXECUTE` to the role of the program that needs the function, then `REVOKE` it from `PUBLIC` |
| right through a grant | revoke that one; `pg_database_owner` has an implicit member that cannot be revoked, so revoke the grant to it |
| right through a membership | `REVOKE INHERIT OPTION FOR` that membership; the membership itself stays |
| the role owns the function | a superuser gives it another owner: not a listed role, without `SUPERUSER` and `BYPASSRLS`, and no listed role becomes its member. Do not revoke `EXECUTE` from the owner: it could no longer replace its function. A `SECURITY DEFINER` function then runs with the rights of the new owner |
| the role is a superuser | apply as a role without `SUPERUSER` that owns the objects of the folder |
| a function nobody needs | its owner, the owner of its schema or a superuser removes it |
| the source of the right is `UNDERIVED` | move the function into the folder and report it as a platform defect |
| a range | recreate it without `SUBTYPE_DIFF` and `CANONICAL`, or with built-in functions there |
| an operator | `ALTER OPERATOR … SET (RESTRICT = NONE, JOIN = NONE)`, as its owner or a superuser |
| a cast | `DROP CAST (a AS b)`, as the owner of one of the two types or a superuser, without `CASCADE`. A program or an object that uses the cast must first call the function by name; the function stays. Where both types are outside the folder and a conversion through text is enough, run `CREATE CAST … WITH INOUT` in the same transaction. To move its function into the folder is not enough: the platform does not manage casts, and `plan` refuses with `engine.unmodeled-class` |

The check guards the functions that the SQL of the folder names itself or pulls
in through a type, an operator, a view or a domain. How a foreign object reacts
to a data change is not our code and not our promise: triggers of tables
outside the folder and event triggers keep working.
