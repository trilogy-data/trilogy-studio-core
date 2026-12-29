import re
import time
from collections.abc import Iterable, Mapping
from logging import getLogger

from trilogy import Environment
from trilogy.authoring import (
    DEFAULT_NAMESPACE,
    Comment,
    Concept,
    DataType,
    MultiSelectStatement,
    PersistStatement,
    Purpose,
    RawSQLStatement,
    SelectStatement,
    ShowStatement,
    ValidateStatement,
    WhereClause,
)
from trilogy.constants import Parsing
from trilogy.core.internal import DEFAULT_CONCEPTS
from trilogy.core.models.core import ListWrapper, TraitDataType
from trilogy.core.statements.author import ChartStatement
from trilogy.core.statements.execute import (
    PROCESSED_STATEMENT_TYPES,
    ProcessedChartLayer,
    ProcessedChartStatement,
    ProcessedCopyStatement,
    ProcessedQuery,
    ProcessedQueryPersist,
    ProcessedRawSQLStatement,
    ProcessedShowStatement,
    ProcessedValidateStatement,
)
from trilogy.dialect.base import BaseDialect
from trilogy.dialect.metadata import (
    handle_processed_show_statement,
    handle_processed_validate_statement,
)
from trilogy.execution.validation.environment import validate_environment
from trilogy.parser import parse_text

from env_helpers import (
    normalize_relative_imports,
    parse_env_from_full_model,
    resolve_import_path,
)
from io_models import (
    ChartLayerOut,
    ChartOut,
    ChartPlacementOut,
    MultiQueryInSchema,
    QueryInSchema,
    QueryOut,
    QueryOutColumn,
)
from server_policy import reject_server_file_reads
from utility import safe_percentage

perf_logger = getLogger("trilogy.performance")

PARSE_CONFIG = Parsing(strict_name_shadow_enforcement=True)


def safe_format_query(input: str) -> str:
    input = input.strip()
    if len(input) == 0:
        return ""
    if input[-1] != ";":
        return input + ";"
    return input


def get_traits(concept: Concept) -> list[str]:
    if isinstance(concept.datatype, TraitDataType):
        return concept.datatype.traits
    return []


_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}")

# Maps Trilogy DataType → the keyword used in `parameter x <type>;` declarations
_DATATYPE_TO_TRILOGY_PARAM_TYPE: dict[DataType, str] = {
    DataType.DATE: "date",
    DataType.DATETIME: "datetime",
    DataType.TIMESTAMP: "datetime",  # Trilogy parameter keyword; both map to datetime
    DataType.INTEGER: "int",
    DataType.BIGINT: "int",
    DataType.NUMBER: "int",
    DataType.FLOAT: "float",
    DataType.NUMERIC: "float",
    DataType.BOOL: "bool",
    DataType.STRING: "string",
}

# Matches the concept address that a parameter is compared against in a filter expression.
# Handles: concept OP :param, concept BETWEEN :p1 AND :p2
_CONCEPT_PARAM_RE = re.compile(
    r"([\w.]+)\s*(?:=|>=|<=|>|<)\s*{param}"
    r"|([\w.]+)\s+between\s+[\w_]+\s+and\s+{param}"
    r"|([\w.]+)\s+between\s+{param}\s+and\s",
    re.IGNORECASE,
)


def _trilogy_type_for(value: str | float) -> str:
    """Infer a Trilogy parameter type from a scalar value."""
    if isinstance(value, str):
        if _DATE_RE.match(value):
            return "date"
        if _TIMESTAMP_RE.match(value):
            return "datetime"
        return "string"
    if isinstance(value, float):
        return "float"
    return "int"


# `<concept> <op> <name>` and `<concept> between <name> and <name>`, for any
# name. Each alternative is anchored to the START of a concept (the
# lookbehind): without it a failed match is retried from every character of a
# long name, which is quadratic in the filter length and runs under the GIL.
_FILTER_COMPARISON = re.compile(
    r"(?<![\w.])([\w.]+)\s*(?:=|>=|<=|>|<)\s*(\w+)\b"
    r"|(?<![\w.])([\w.]+)\s+between\s+(\w+)\s+and\s+(\w*)",
    re.IGNORECASE,
)
_PARAM_TOKEN = re.compile(r":\w+")


def _concepts_compared_to(
    filter_strings: list[str], wanted: Iterable[str]
) -> dict[str, list[str]]:
    """For each wanted parameter name, the concept addresses it is compared
    against: the first comparison in each filter, in filter order.

    One pass over the filters for all parameters. This used to be one regex
    search per parameter per filter, so an `in (...)` filter over N values
    cost N searches of a string N tokens long: 2,000 values took 10s, and
    5,000 held a worker (and the GIL) for over a minute.
    """
    wanted = set(wanted)
    found: dict[str, list[str]] = {}
    for fs in filter_strings:
        seen: set[str] = set()
        for match in _FILTER_COMPARISON.finditer(fs):
            concept, name, between_concept, low, high = match.groups()
            pairs = (
                [(name, concept)]
                if concept
                else [(low, between_concept), (high, between_concept)]
            )
            for param, address in pairs:
                if param in wanted and param not in seen:
                    seen.add(param)
                    found.setdefault(param, []).append(address)
    return found


def _param_type_from_concepts(addresses: list[str], env: "Environment") -> str | None:
    for address in addresses:
        concept = env.concepts.get(address) or env.concepts.get(f"local.{address}")
        if concept and isinstance(concept.datatype, DataType):
            return _DATATYPE_TO_TRILOGY_PARAM_TYPE.get(concept.datatype)
    return None


def _concept_type_for_param(
    param_name: str,
    filter_strings: list[str],
    env: "Environment",
) -> str | None:
    """Return the Trilogy type that matches the concept being filtered by param_name.

    Scans each filter string for comparisons involving param_name and looks up
    the concept on the other side to determine its DataType.
    """
    compared = _concepts_compared_to(filter_strings, [param_name])
    return _param_type_from_concepts(compared.get(param_name, []), env)


def _strip_param_colons(filter_string: str, parameters: Mapping[str, object]) -> str:
    """Replace each `:name` that is a parameter key with the bare `name`, in
    one pass (a `str.replace` per parameter is parameters x filter length)."""
    return _PARAM_TOKEN.sub(
        lambda m: m.group(0)[1:] if m.group(0) in parameters else m.group(0),
        filter_string,
    )


def prepare_filter_params(
    extra_filters: list[str],
    parameters: dict[str, str | int | float],
    env: "Environment | None" = None,
) -> tuple[str, list[str], dict[str, str | int | float]]:
    """Shared logic for processing parameterized filter expressions.

    Returns (param_declarations, cleaned_filters, param_kwargs) where:
    - param_declarations: Trilogy ``parameter`` statements to prepend to a parse string
    - cleaned_filters: filter strings with ``:param`` tokens replaced by bare names
    - param_kwargs: parameter values keyed by bare name (for ``env.set_parameters``)
    """
    declarations: list[str] = []
    param_kwargs: dict[str, str | int | float] = {}

    # Colons stripped, so both the concept-type lookup and the parse see the
    # bare param names the filter will actually use.
    cleaned = [
        _strip_param_colons(fs, parameters) for fs in extra_filters if fs.strip()
    ]
    names = {key: key.lstrip(":") for key in parameters}
    compared = _concepts_compared_to(cleaned, names.values()) if env else {}

    for key, value in parameters.items():
        # keys arrive as :paramN — strip the colon for use in Trilogy source
        name = names[key]
        # Prefer the type derived from the concept being filtered (most accurate);
        # fall back to inference from the value string.
        param_type = (
            _param_type_from_concepts(compared.get(name, []), env) if env else None
        ) or _trilogy_type_for(value)
        declarations.append(f"\nparameter {name} {param_type};")
        # Normalize value to match the declared type — e.g. Luxon DateTime
        # serialises as a full ISO timestamp ('1992-12-20T22:19:57.462Z') but
        # set_parameters only accepts 'YYYY-MM-DD' for date parameters.
        if param_type == "date" and isinstance(value, str):
            value = _DATE_RE.match(value[:10]) and value[:10] or value
        param_kwargs[name] = value
    param_declarations = "".join(declarations)

    return param_declarations, cleaned, param_kwargs


def filters_to_conditional(
    extra_filters: list[str],
    parameters: dict[str, str | int | float],
    env: Environment,
    filter_scope: str = "q0",
) -> WhereClause | None:
    param_declarations, cleaned, param_kwargs = prepare_filter_params(
        extra_filters, parameters, env
    )

    if not cleaned:
        return None

    final = [f"({fs})" for fs in cleaned]

    # Register parameter values on the real env so the concepts are available when
    # the actual query is generated. Parse into the same env so the WhereClause
    # references the same concept instances.
    env.set_parameters(**param_kwargs)
    final_conditions = " AND ".join(final)
    idx = len(cleaned) - 1
    _, fparsed = parse_text(
        # The throwaway select alias must be unique per (scope, filter): a
        # batch of dashboard queries parses its batch-level filter and every
        # per-query filter into ONE environment, and a repeated name is a
        # redeclaration error that fails the query.
        f"{param_declarations}\nWHERE {final_conditions} SELECT 1 as __ftest_{filter_scope}_{idx};",
        env,
        parse_config=PARSE_CONFIG,
    )
    return (
        fparsed[-1].where_clause if isinstance(fparsed[-1], SelectStatement) else None
    )


def _select_to_columns(
    select: "SelectStatement | MultiSelectStatement", env: Environment
) -> list[QueryOutColumn]:
    """Project a select's output components onto the wire column model."""
    return [
        QueryOutColumn(
            name=x.name if x.namespace == DEFAULT_NAMESPACE else x.address,
            datatype=env.concepts[x.address].datatype,
            purpose=env.concepts[x.address].purpose,
            traits=get_traits(env.concepts[x.address]),
            description=env.concepts[x.address].metadata.description,
            keys=list(env.concepts[x.address].keys or []) or None,
        )
        for x in select.output_components
    ]


def generate_single_query(
    query: str,
    env: Environment,
    dialect: BaseDialect,
    extra_filters: list[str] | None = None,
    parameters: dict[str, str | int | float] | None = None,
    enable_performance_logging: bool = True,
    extra_conditional: WhereClause | None = None,
    filter_scope: str = "q0",
    cleanup_concepts: bool = False,
) -> tuple[
    PROCESSED_STATEMENT_TYPES | None,
    list[QueryOutColumn],
    list[dict] | None,
    int,
    # Per-layer columns; set only for `chart ...` statements, where each layer
    # is an independent select the client has to resolve fields against.
    list[list[QueryOutColumn]] | None,
]:
    start_time = time.time()

    # Parse the query
    parse_start = time.time()

    # this is pretty hacky
    # TODO: better job
    if cleanup_concepts:
        pre_concepts = {k: v for k, v in env.concepts.items() if v.name in query}
    else:
        pre_concepts = {}
    env, parsed = parse_text(safe_format_query(query), env, parse_config=PARSE_CONFIG)
    # Before anything is rendered: rendering is what opens a .sql datasource.
    reject_server_file_reads(env)
    parse_time = time.time() - parse_start
    default_return: list[QueryOutColumn] = []
    default_values: list[dict] | None = None
    # A chart statement counts once no matter how many layers it holds: it is
    # one statement, and consumers use this to reject multi-select input.
    select_count = sum(
        1
        for s in parsed
        if isinstance(
            s,
            (SelectStatement, MultiSelectStatement, PersistStatement, ChartStatement),
        )
    )
    # Comments are parsed as statements; a query ending in (or consisting only
    # of) comments should return results from the last real statement rather
    # than a blank result for the trailing comment.
    meaningful = [s for s in parsed if not isinstance(s, Comment)]
    if not meaningful:
        if enable_performance_logging:
            perf_logger.debug(
                f"No parsed statements (empty query) - Parse time: {parse_time:.4f}s"
            )
        return None, default_return, default_values, 0, None

    final = meaningful[-1]
    variables = parameters or {}

    # Handle different statement types
    if isinstance(final, RawSQLStatement):
        if enable_performance_logging:
            total_time = time.time() - start_time
            perf_logger.debug(
                f"Raw SQL generation - Total: {total_time:.4f}s | "
                f"Parse: {parse_time:.4f}s | "
            )
        return (
            ProcessedRawSQLStatement(text=final.text),
            default_return,
            default_values,
            select_count,
            None,
        )
    elif isinstance(final, ShowStatement):
        base = dialect.generate_queries(env, [final])[-1]
        assert isinstance(base, ProcessedShowStatement)
        results = handle_processed_show_statement(
            base,
            [
                dialect.compile_statement(x)
                for x in base.output_values
                if isinstance(
                    x, (ProcessedQuery, ProcessedQueryPersist, ProcessedCopyStatement)
                )
            ],
        )
        return (
            base,
            [
                QueryOutColumn(name=x, datatype=DataType.STRING, purpose=Purpose.KEY)
                for x in results.columns
            ],
            results.as_dict(),
            select_count,
            None,
        )
    elif isinstance(final, (ValidateStatement)):
        base = dialect.generate_queries(env, [final])[-1]
        assert isinstance(base, ProcessedValidateStatement)
        validate_results = handle_processed_validate_statement(
            base,
            dialect,
            validate_environment_func=lambda scope, targets: validate_environment(
                env, scope=scope, targets=targets, generate_only=True
            ),
        )
        return (
            base,
            (
                [
                    QueryOutColumn(
                        name=x, datatype=DataType.STRING, purpose=Purpose.KEY
                    )
                    for x in validate_results.columns
                ]
                if validate_results
                else []
            ),
            validate_results.as_dict() if validate_results else None,
            select_count,
            None,
        )
    if not isinstance(
        final,
        (SelectStatement, MultiSelectStatement, PersistStatement, ChartStatement),
    ):
        columns: list[QueryOutColumn] = []
        if enable_performance_logging:
            total_time = time.time() - start_time
            perf_logger.debug(
                f"Non-query generation - Total: {total_time:.4f}s | "
                f"Parse: {parse_time:.4f}s | "
            )
        return None, columns, None, select_count, None

    # A chart statement is a bundle of selects, one per layer. Everything below
    # - column projection, extra filters, concept cleanup - runs off those layer
    # selects, with the first layer standing in for the result grid, since the
    # first layer's SQL is what `query_to_output` hands back as `generated_sql`.
    final_select: SelectStatement | MultiSelectStatement
    if isinstance(final, ChartStatement):
        layer_selects = [
            layer.select for layer in final.layers if layer.select is not None
        ]
        if not layer_selects:
            return None, [], None, select_count, None
        final_select = layer_selects[0]
        candidates = layer_selects
    else:
        final_select = final.select if isinstance(final, PersistStatement) else final
        candidates = (
            final_select.selects
            if isinstance(final_select, MultiSelectStatement)
            else [final_select]
        )
    # Process columns
    col_start = time.time()
    columns = _select_to_columns(final_select, env)
    # Every chart layer is its own select over its own grain, so the client
    # needs a column map per layer to resolve field types, format hints and
    # colour scales. Built here, before `cleanup_concepts` sweeps the
    # locally-derived `<- expr as name` bindings back out of the environment.
    layer_columns: list[list[QueryOutColumn]] | None = (
        [_select_to_columns(select, env) for select in candidates]
        if isinstance(final, ChartStatement)
        else None
    )
    col_time = time.time() - col_start

    # Set limits and process filters
    limit_filter_start = time.time()

    # `where_clause` is derived (the AND fold of `where_clauses`) and memoized
    # on the stage list's identity, so extra filters are added by replacing the
    # list with an extended copy - never by mutating the fold or the list.
    if extra_filters:
        conditional = filters_to_conditional(
            extra_filters, variables, env, filter_scope=filter_scope
        )
        if conditional:
            for candidate in candidates:
                candidate.where_clauses = [*candidate.where_clauses, conditional]
    if extra_conditional:
        for candidate in candidates:
            candidate.where_clauses = [*candidate.where_clauses, extra_conditional]

    limit_filter_time = time.time() - limit_filter_start

    # Generate the final query
    gen_start = time.time()
    output_statement = dialect.generate_queries(env, [final])[-1]
    gen_time = time.time() - gen_start

    if enable_performance_logging:
        total_time = time.time() - start_time
        perf_logger.info(
            f"Query generation details - Total: {total_time:.4f}s | "
            f"Parse: {parse_time:.4f}s ({safe_percentage(parse_time, total_time):.1f}%) | "
            f"Columns: {col_time:.4f}s ({safe_percentage(col_time, total_time):.1f}%) | "
            f"Filters: {limit_filter_time:.4f}s ({safe_percentage(limit_filter_time, total_time):.1f}%) | "
            f"Generation: {gen_time:.4f}s ({safe_percentage(gen_time, total_time):.1f}%)"
        )
    if cleanup_concepts:
        # A chart derives concepts in every layer select (each `<- expr as name`
        # binding), so all of them have to be swept, not just the first.
        cleanup_targets: list[SelectStatement | MultiSelectStatement] = (
            list(candidates) if isinstance(final, ChartStatement) else [final_select]
        )
        for cleanup_target in cleanup_targets:
            for k in cleanup_target.locally_derived:
                perf_logger.info(f"Cleaning up concept: {k}")
                env.remove_concept(k)
                if k in pre_concepts:
                    env.add_concept(pre_concepts[k], force=True)
                    # env.concepts[k] = pre_concepts[k]
    return output_statement, columns, default_values, select_count, layer_columns


def generate_query_core(
    query: QueryInSchema,
    dialect: BaseDialect,
    enable_performance_logging: bool = True,
) -> tuple[
    PROCESSED_STATEMENT_TYPES | None,
    list[QueryOutColumn],
    list[dict] | None,
    int,
    # Per-layer columns; set only for `chart ...` statements, where each layer
    # is an independent select the client has to resolve fields against.
    list[list[QueryOutColumn]] | None,
]:
    if enable_performance_logging:
        start_time = time.time()
        env_start = time.time()

    # Environment setup
    env = parse_env_from_full_model(
        query.full_model.sources,
        files=query.files,
        working_path=query.working_path,
    )

    if enable_performance_logging:
        env_time = time.time() - env_start
        import_start = time.time()

    normalized_query = normalize_relative_imports(query.query, query.current_filename)

    # Process imports
    import_strings = []
    for imp in query.imports:
        normalized_import_name = resolve_import_path(imp.name, query.current_filename)
        if imp.alias:
            imp_string = f"import {normalized_import_name} as {imp.alias};"
        else:
            imp_string = f"import {normalized_import_name};"
        import_strings.append(imp_string)

    if import_strings:
        full_imp_string = "\n".join(import_strings)
        parse_text(full_imp_string, env, parse_config=PARSE_CONFIG)

    if enable_performance_logging:
        import_time = time.time() - import_start
        gen_start = time.time()

    # Generate query
    target, columns, results, select_count, layer_columns = generate_single_query(
        normalized_query,
        env,
        dialect,
        query.extra_filters,
        query.parameters,
    )

    if enable_performance_logging:
        gen_time = time.time() - gen_start
        total_time = time.time() - start_time
        perf_logger.info(
            f"Query core timing - Total: {total_time:.4f}s | "
            f"Env setup: {env_time:.4f}s ({safe_percentage(env_time, total_time):.1f}%) | "
            f"Imports: {import_time:.4f}s ({safe_percentage(import_time, total_time):.1f}%) | "
            f"Generation: {gen_time:.4f}s ({safe_percentage(gen_time, total_time):.1f}%)"
        )

    return target, columns, results, select_count, layer_columns


def generate_multi_query_core(
    query: MultiQueryInSchema,
    dialect: BaseDialect,
    enable_performance_logging: bool = True,
    cleanup_concepts: bool = True,
) -> list[
    tuple[
        str | None,
        PROCESSED_STATEMENT_TYPES | Exception | None,
        list[QueryOutColumn],
        list[dict] | None,
        list[list[QueryOutColumn]] | None,
    ],
]:
    if enable_performance_logging:
        start_time = time.time()

    if enable_performance_logging:
        env_time = time.time() - start_time
        import_start = time.time()

    extra_filters = query.extra_filters
    variables = query.parameters or {}

    def build_env():
        benv = parse_env_from_full_model(
            query.full_model.sources,
            files=query.files,
            working_path=query.working_path,
        )
        imports = []
        for imp in query.imports:
            if imp.alias:
                imports.append(f"import {imp.name} as {imp.alias};")
            else:
                imports.append(f"import {imp.name};")
        imp_string = "\n".join(imports)
        parse_text(imp_string, benv, parse_config=PARSE_CONFIG)
        conditional = None
        if extra_filters:
            conditional = filters_to_conditional(
                extra_filters, variables, benv, filter_scope="batch"
            )
        return benv, conditional

    env, conditional = build_env()

    if enable_performance_logging:
        import_time = time.time() - import_start
        queries_start = time.time()

    all: list[
        tuple[
            str | None,
            PROCESSED_STATEMENT_TYPES | Exception | None,
            list[QueryOutColumn],
            list[dict] | None,
            list[list[QueryOutColumn]] | None,
        ]
    ] = []
    default_return: list[QueryOutColumn] = []

    for idx, subquery in enumerate(query.queries):
        try:
            generated, columns, values, _, layer_columns = generate_single_query(
                subquery.query,
                env,
                dialect,
                extra_filters=subquery.extra_filters,
                parameters=subquery.parameters,
                enable_performance_logging=enable_performance_logging,
                extra_conditional=conditional,
                filter_scope=f"q{idx}",
                cleanup_concepts=cleanup_concepts,
            )
            all.append((subquery.label, generated, columns, values, layer_columns))
        except Exception as e:  # noqa: BLE001 -- isolate failure to this batch item
            perf_logger.error(f"Error generating query '{subquery.query}': {e}")
            # log full traceback
            import traceback

            traceback_str = traceback.format_exc()
            perf_logger.error(traceback_str)
            all.append((subquery.label, e, default_return, None, None))
            # rebuild env, as we assume that cleanup might not have happened

            env, conditional = build_env()

    if enable_performance_logging:
        queries_time = time.time() - queries_start
        total_time = time.time() - start_time
        perf_logger.info(
            f"Multi-query generation - Total: {total_time:.4f}s | "
            f"Env setup: {env_time:.4f}s ({safe_percentage(env_time, total_time):.1f}%) | "
            f"Imports: {import_time:.4f}s ({safe_percentage(import_time, total_time):.1f}%) | "
            f"Queries: {queries_time:.4f}s ({safe_percentage(queries_time, total_time):.1f}%) | "
            f"Query count: {len(query.queries)}"
        )

    return all


def _serialize_bound_params(
    bound_params: dict | None,
) -> dict[str, str | int | float | list] | None:
    """Bound SQL params, with ListWrapper flattened to a plain list."""
    if not bound_params:
        return None
    return {
        k: list(v) if isinstance(v, ListWrapper) else v
        for k, v in bound_params.items()
        if isinstance(v, (str, int, float, ListWrapper))
    } or None


def _chart_layer_to_output(
    layer: ProcessedChartLayer,
    dialect: BaseDialect,
    columns: list[QueryOutColumn] | None = None,
) -> ChartLayerOut:
    sql: str | None = None
    parameters: dict[str, str | int | float | list] | None = None
    if layer.query is not None:
        sql, bound_params = dialect.compile_statement_with_params(layer.query)
        parameters = _serialize_bound_params(bound_params)
    return ChartLayerOut(
        chart_type=layer.layer_type.value,
        generated_sql=sql,
        parameters=parameters,
        x_fields=list(layer.x_fields),
        y_fields=list(layer.y_fields),
        color_field=layer.color_field,
        size_field=layer.size_field,
        group_field=layer.group_field,
        x_trellis_field=layer.x_trellis_field,
        y_trellis_field=layer.y_trellis_field,
        geo_field=layer.geo_field,
        annotation_field=layer.annotation_field,
        field_labels=dict(layer.field_labels),
        columns=list(columns or []),
    )


def chart_to_output(
    target: ProcessedChartStatement,
    columns: list[QueryOutColumn],
    label: str | None,
    dialect: BaseDialect,
    select_count: int | None = None,
    layer_columns: list[list[QueryOutColumn]] | None = None,
) -> QueryOut:
    """Project a chart statement onto QueryOut.

    Each layer carries its own SQL, but `generated_sql` is the first layer's
    so a client that knows nothing about charts still runs something useful
    and renders the rows as a table.
    """
    per_layer = layer_columns or []
    chart = ChartOut(
        layers=[
            _chart_layer_to_output(
                layer, dialect, per_layer[i] if i < len(per_layer) else None
            )
            for i, layer in enumerate(target.layers)
        ],
        placements=[
            ChartPlacementOut(
                kind=placement.kind.value,
                value=(
                    placement.value
                    if isinstance(placement.value, (str, int, float, bool))
                    or placement.value is None
                    else str(placement.value)
                ),
                label=placement.label,
            )
            for placement in target.placements
        ],
        hide_legend=target.hide_legend,
        show_title=target.show_title,
        scale_x=target.scale_x,
        scale_y=target.scale_y,
    )
    primary = chart.layers[0] if chart.layers else None
    return QueryOut(
        generated_sql=primary.generated_sql if primary else None,
        columns=columns,
        label=label,
        select_count=select_count,
        parameters=primary.parameters if primary else None,
        chart=chart,
    )


def query_to_output(
    target,
    columns,
    results: list[dict] | None,
    label: str | None,
    dialect: BaseDialect,
    enable_performance_logging: bool = True,
    select_count: int | None = None,
    layer_columns: list[list[QueryOutColumn]] | None = None,
) -> QueryOut:
    if enable_performance_logging:
        start_time = time.time()

    if not target:
        if enable_performance_logging:
            perf_logger.debug(
                f"Empty output generation: {time.time() - start_time:.4f}s"
            )
        return QueryOut(
            generated_sql=None, columns=columns, label=label, select_count=select_count
        )
    if isinstance(target, Exception):
        return QueryOut(
            generated_sql=None,
            columns=[],
            error=str(target),
            label=label,
            select_count=select_count,
        )
    elif isinstance(target, ProcessedChartStatement):
        return chart_to_output(
            target, columns, label, dialect, select_count, layer_columns
        )
    elif (
        isinstance(target, ProcessedShowStatement)
        and DEFAULT_CONCEPTS["query_text"].address in target.output_columns
    ):
        assert results is not None
        return QueryOut(
            generated_sql=results[0][DEFAULT_CONCEPTS["query_text"].safe_address],
            generated_output=results,
            columns=columns,
            label=label,
            select_count=select_count,
        )
    else:
        compile_start = time.time()
        sql, bound_params = dialect.compile_statement_with_params(target)
        compile_time = time.time() - compile_start
        # Serialize params: scalars pass through, ListWrapper exposes .data as a plain list
        serializable_params = _serialize_bound_params(bound_params)

        output = QueryOut(
            generated_sql=sql,
            generated_output=results,
            columns=columns,
            label=label,
            select_count=select_count,
            parameters=serializable_params or None,
        )

        if enable_performance_logging:
            total_time = time.time() - start_time
            perf_logger.debug(
                f"SQL output generation - Total: {total_time:.4f}s | "
                f"SQL Compilation: {compile_time:.4f}s ({safe_percentage(compile_time, total_time):.1f}%) | "
                f"SQL length: {len(sql)} chars"
            )

        return output


# def pipeline_commands():
