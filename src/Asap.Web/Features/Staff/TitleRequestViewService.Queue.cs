using System.Data;
using System.Globalization;
using System.Linq.Expressions;
using Asap.Web.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace Asap.Web.Features.Staff;

public sealed record TitleQueueSort(string Column, string Direction);
public sealed record TitleQueueAnchor(string Id, string Version);

public sealed record TitleQueueQuery(
    string? Scope = null,
    string Status = RequestStatus.Suggestion,
    string? Search = null,
    string Claim = "all",
    string? Tag = null,
    string Similarity = "all",
    IReadOnlyList<TitleQueueSort>? Sort = null,
    int Page = 1,
    TitleQueueAnchor? Anchor = null)
{
    internal bool IsValid() =>
        Status is RequestStatus.Suggestion or RequestStatus.OutstandingPurchase or RequestStatus.PendingHold
            or RequestStatus.HoldPlaced or RequestStatus.Closed &&
        Claim is "all" or "mine" or "unclaimed" or "mine_unclaimed" &&
        Similarity is "all" or "similar" or "unique" &&
        Page >= 1 && Search?.Contains('\0') != true && Tag?.Length is not > 256 &&
        (Sort is null || Sort.Count <= 7 && Sort.All(sort => sort is not null &&
            sort.Column is "barcode" or "title" or "format" or "submitted" or "library" or "claim" or "identifier" &&
            sort.Direction is "asc" or "desc") && Sort.Select(sort => sort.Column).Distinct().Count() == Sort.Count) &&
        (Anchor is null || TryAnchor(Anchor, out _, out _));

    internal static bool TryAnchor(TitleQueueAnchor anchor, out long id, out byte[] version)
    {
        var validVersion = StaffVersion.TryDecode(anchor.Version, out version);
        return long.TryParse(anchor.Id, NumberStyles.None, CultureInfo.InvariantCulture, out id) && id > 0 && validVersion;
    }
}

public sealed record TitleQueueResult(
    IReadOnlyList<TitleRequestDto> Items,
    string Scope,
    string Status,
    int Page,
    int PageSize,
    int Total,
    IReadOnlyDictionary<string, int> StatusCounts,
    int SuggestionClaimTotal,
    IReadOnlyList<OrganizationChoice> Organizations,
    IReadOnlyList<string> WorkflowTags,
    string Tag,
    bool? AnchorMatches);

public sealed record ClosedTitlePreview(string Scope, IReadOnlyList<ClosedTitlePreviewItem> Items);
public sealed record ClosedTitlePreviewItem(
    string Id, string Type, string Status, int LibraryOrgId, string LibraryOrgName, string Title, string? CloseReason, string Version);

public sealed partial class TitleRequestViewService
{
    private const int QueuePageSize = 25;
    private const string BinaryCollation = "Latin1_General_100_BIN2";
    private const string SearchCaseCollation = "Latin1_General_100_CI_AS_SC";
    private static readonly char[] QueueSearchWhitespace = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff".ToCharArray();

    public async Task<TitleQueueResult?> ListAsync(
        CurrentStaff staff, LibraryScope requestedScope, CancellationToken cancellationToken, TitleQueueQuery? query = null)
    {
        try
        {
            return await ReadQueueAsync(staff, requestedScope, query ?? new TitleQueueQuery(), cancellationToken);
        }
        catch (Exception exception) when (SqlReadCancellation.Matches(exception, cancellationToken))
        {
            throw new OperationCanceledException("Title queue read was cancelled.", exception, cancellationToken);
        }
    }

    private async Task<TitleQueueResult?> ReadQueueAsync(
        CurrentStaff staff, LibraryScope requestedScope, TitleQueueQuery query, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.Snapshot, cancellationToken);
        var (scope, organizations) = await ReadQueueScopeAsync(context, staff, requestedScope, cancellationToken);
        if (scope.Kind == LibraryScopeKind.System ||
            scope.Kind == LibraryScopeKind.Library && !organizations.Any(item => item.Id == scope.OrganizationId))
        {
            return null;
        }

        var population = QueuePopulation(context, scope.OrganizationId);
        var stageCounts = await population.GroupBy(item => item.Status)
            .Select(group => new { Status = group.Key, Count = group.Count() })
            .ToDictionaryAsync(item => item.Status, item => item.Count, cancellationToken);
        var claimed = RestrictClaim(population, query.Claim, staff.Id);
        var suggestionClaimTotal = query.Claim == "all" ? stageCounts.GetValueOrDefault(RequestStatus.Suggestion)
            : await claimed.CountAsync(item => item.Status == RequestStatus.Suggestion, cancellationToken);

        var tagged = QueueTags(context, population);
        var tags = await tagged.Select(tag => EF.Functions.Collate(tag.Label, BinaryCollation)).Distinct().ToListAsync(cancellationToken);
        var filtered = SearchQueue(context, claimed.Where(item => item.Status == query.Status), query.Search);
        var tag = tags.Contains(query.Tag ?? "all", StringComparer.Ordinal) ? query.Tag! : "all";
        if (tag != "all")
        {
            filtered = filtered.Where(item => tagged.Any(link => link.RequestId == item.Id &&
                EF.Functions.Collate(link.Label, BinaryCollation) == tag && EF.Functions.DataLength(link.Label) == tag.Length * 2));
        }
        if (query.Status == RequestStatus.Suggestion && query.Similarity != "all")
        {
            var related = SimilarityPopulation(context, scope.OrganizationId);
            var hasRelated = related.Where(source =>
                source.BibId != null && related.Any(other => other.Id != source.Id && other.BibId == source.BibId) ||
                EF.Functions.DataLength(source.IdentifierKey) > 0 && related.Any(other => other.Id != source.Id && other.IdentifierKey == source.IdentifierKey) ||
                EF.Functions.DataLength(source.TitleKey) > 0 && related.Any(other => other.Id != source.Id && other.TitleKey == source.TitleKey))
                .Select(source => source.Id);
            filtered = query.Similarity == "similar"
                ? filtered.Where(item => hasRelated.Contains(item.Id))
                : filtered.Where(item => !hasRelated.Contains(item.Id));
        }

        var total = await filtered.CountAsync(cancellationToken);
        var page = Math.Min(query.Page, (Math.Max(1, total) - 1) / QueuePageSize + 1);
        var pageRows = total == 0 ? [] : await OrderQueue(context, filtered, query.Sort)
            .Skip((page - 1) * QueuePageSize).Take(QueuePageSize)
            .Select(item => new { item.Id, item.PhaseEnteredAt }).ToListAsync(cancellationToken);
        var ids = pageRows.Select(item => item.Id).ToArray();
        IReadOnlyList<TitleRequestDto> items = [];
        if (ids.Length > 0)
        {
            var rows = await population.Where(item => ids.Contains(item.Id)).ToDictionaryAsync(item => item.Id, cancellationToken);
            var related = await LoadRelatedAsync(context, ids, scope.OrganizationId, cancellationToken);
            items = await BuildDtosAsync(context, ids.Select(id => rows[id]).ToArray(), related, staff,
                scope.OrganizationId, includeActivity: false, cancellationToken,
                pageRows.ToDictionary(item => item.Id, item => item.PhaseEnteredAt));
        }

        bool? anchorMatches = null;
        if (query.Anchor is { } anchor && TitleQueueQuery.TryAnchor(anchor, out var anchorId, out var anchorVersion))
        {
            anchorMatches = await population.AnyAsync(item =>
                item.Id == anchorId && item.Status == query.Status && item.RowVersion == anchorVersion, cancellationToken);
        }
        await transaction.CommitAsync(cancellationToken);
        return new(items, scope.ToTransportValue(), query.Status, page, QueuePageSize, total, stageCounts, suggestionClaimTotal,
            organizations, tags, tag, anchorMatches);
    }

    public async Task<ClosedTitlePreview?> PreviewClosedDeletionAsync(
        CurrentStaff staff, LibraryScope requestedScope, CancellationToken cancellationToken)
    {
        if (staff.Role is not (StaffRole.Admin or StaffRole.SuperAdmin) ||
            staff.Role == StaffRole.Admin && requestedScope != LibraryScope.ForLibrary(staff.OrganizationId))
        {
            return null;
        }
        await using var context = await contextFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await context.Database.BeginTransactionAsync(IsolationLevel.Snapshot, cancellationToken);
        var (scope, organizations) = await ReadQueueScopeAsync(context, staff, requestedScope, cancellationToken);
        if (scope.Kind == LibraryScopeKind.System ||
            scope.Kind == LibraryScopeKind.Library && !organizations.Any(item => item.Id == scope.OrganizationId))
        {
            return null;
        }

        var closed = QueuePopulation(context, scope.OrganizationId).Where(item => item.Status == RequestStatus.Closed);
        var rows = await OrderQueue(context, closed, null).Select(item => new
            { item.Id, item.Title, item.LibraryId, item.LibraryName, item.CloseReason, item.Version }).ToListAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return new(scope.ToTransportValue(), rows.Select(item => new ClosedTitlePreviewItem(
            item.Id.ToString(CultureInfo.InvariantCulture), "title_request", RequestStatus.Closed, item.LibraryId, item.LibraryName,
            item.Title, item.CloseReason, StaffVersion.Encode(item.Version))).ToArray());
    }

    private static async Task<(LibraryScope Scope, List<OrganizationChoice> Organizations)> ReadQueueScopeAsync(
        AsapDbContext context, CurrentStaff staff, LibraryScope requestedScope, CancellationToken cancellationToken)
    {
        var scope = staff.Role == StaffRole.SuperAdmin ? requestedScope : LibraryScope.ForLibrary(staff.OrganizationId);
        var organizations = await context.Organizations.AsNoTracking()
            .Where(item => item.Id > LibraryScope.SystemOrganizationId &&
                item.OrganizationCodeId == OrganizationAuthority.LibraryOrganizationCodeId && item.IsActive &&
                (staff.Role == StaffRole.SuperAdmin || item.Id == staff.OrganizationId))
            .OrderBy(item => item.DisplayName).ThenBy(item => item.Id)
            .Select(item => new OrganizationChoice(item.Id, item.DisplayName)).ToListAsync(cancellationToken);
        return (scope, organizations);
    }

    private static IQueryable<TitleRequest> QueuePopulation(AsapDbContext context, int? organizationId) =>
        organizationId is int id
            ? context.TitleRequests.AsNoTracking().Where(item => item.LibraryOrganizationId == id)
            : context.TitleRequests.AsNoTracking();

    private static IQueryable<TitleRequest> RestrictClaim(IQueryable<TitleRequest> rows, string claim, long staffId) => claim switch
    {
        "mine" => rows.Where(item => item.ClaimedByStaffUserId == staffId),
        "unclaimed" => rows.Where(item => item.ClaimedByStaffUserId == null),
        "mine_unclaimed" => rows.Where(item => item.ClaimedByStaffUserId == staffId || item.ClaimedByStaffUserId == null),
        _ => rows
    };

    private static IQueryable<TitleRequest> SearchQueue(AsapDbContext context, IQueryable<TitleRequest> rows, string? search)
    {
        var text = search?.Trim(QueueSearchWhitespace);
        if (string.IsNullOrEmpty(text))
        {
            return rows;
        }
        if (text.Length > 500)
        {
            return rows.Where(_ => false);
        }
        var pattern = "%" + text.Replace("~", "~~").Replace("%", "~%")
            .Replace("_", "~_").Replace("[", "~[") + "%";
        return from item in rows
               let needle = EF.Functions.Collate(EF.Functions.Collate(pattern, SearchCaseCollation).ToLower(), BinaryCollation)
               let library = context.Organizations.Where(org => org.Id == item.LibraryOrganizationId)
                   .Select(org => org.DisplayName).FirstOrDefault() ?? item.LibraryNameSnapshot ?? ""
               where EF.Functions.Like(EF.Functions.Collate(EF.Functions.Collate(item.Title, SearchCaseCollation).ToLower(), BinaryCollation), needle, "~") ||
                   EF.Functions.Like(EF.Functions.Collate(EF.Functions.Collate(item.Author!, SearchCaseCollation).ToLower(), BinaryCollation), needle, "~") ||
                   EF.Functions.Like(EF.Functions.Collate(EF.Functions.Collate(item.NameFirst!, SearchCaseCollation).ToLower(), BinaryCollation), needle, "~") ||
                   EF.Functions.Like(EF.Functions.Collate(EF.Functions.Collate(item.NameLast!, SearchCaseCollation).ToLower(), BinaryCollation), needle, "~") ||
                   EF.Functions.Like(EF.Functions.Collate(EF.Functions.Collate(item.Barcode, SearchCaseCollation).ToLower(), BinaryCollation), needle, "~") ||
                   EF.Functions.Like(EF.Functions.Collate(EF.Functions.Collate(item.Identifier!, SearchCaseCollation).ToLower(), BinaryCollation), needle, "~") ||
                   item.BibId.HasValue && EF.Functions.Like(EF.Functions.Collate(item.BibId.Value.ToString(), BinaryCollation), needle, "~") ||
                   EF.Functions.Like(EF.Functions.Collate(EF.Functions.Collate(library, SearchCaseCollation).ToLower(), BinaryCollation), needle, "~")
               select item;
    }

    private sealed class QueueTag
    {
        public long RequestId { get; init; }
        public required string Label { get; init; }
    }

    private static IQueryable<QueueTag> QueueTags(AsapDbContext context, IQueryable<TitleRequest> population)
    {
        var links = from item in population
                    join link in context.TitleRequestWorkflowTags on item.Id equals link.TitleRequestId
                    join tag in context.WorkflowTags on link.WorkflowTagId equals tag.Id
                    select new { item.Id, tag.Code, tag.Label };
        // Keep the pre-tag identifier results visible under the same fallback policy as the row DTO.
        var inferred = from item in population
                       where (item.IsbnCheckStatus == IdentifierCheckState.Found || item.IsbnCheckStatus == IdentifierCheckState.NotFound) &&
                           item.IsbnCheckLastErrorCode != IdentifierCheckState.IncompleteResultsErrorCode &&
                           (item.BibIdStaffVerified || item.LastPromoterCheckUtc == null || item.LastCheckedUtc > item.LastPromoterCheckUtc) &&
                           !links.Any(link => link.Id == item.Id && IdentifierLookupTags.InDisplayOrder.Contains(link.Code))
                       join tag in context.WorkflowTags on
                           (item.IsbnCheckStatus == IdentifierCheckState.Found ? IdentifierLookupTags.Found : IdentifierLookupTags.NotFound) equals tag.Code
                       select new { item.Id, tag.Label };
        return links.Select(item => new { item.Id, item.Label }).Concat(inferred)
            .Select(item => new QueueTag { RequestId = item.Id, Label = item.Label });
    }

    private sealed class QueueOrderRow
    {
        public long Id { get; init; }
        public DateTime PhaseEnteredAt { get; init; }
        public DateTime Updated { get; init; }
        public DateTime Created { get; init; }
        public required string Barcode { get; init; }
        public required string Title { get; init; }
        public required string Format { get; init; }
        public int LibraryId { get; init; }
        public required string LibraryName { get; init; }
        public required string Claim { get; init; }
        public required string Identifier { get; init; }
        public string? CloseReason { get; init; }
        public required byte[] Version { get; init; }
    }

    private static IOrderedQueryable<QueueOrderRow> OrderQueue(
        AsapDbContext context, IQueryable<TitleRequest> filtered, IReadOnlyList<TitleQueueSort>? sorts)
    {
        var rows = from item in filtered
                   join format in context.MaterialFormats on item.MaterialFormatId equals format.Id
                   join library in context.Organizations on item.LibraryOrganizationId equals library.Id
                   select new QueueOrderRow
                   {
                       Id = item.Id,
                       PhaseEnteredAt = context.TitleRequestEvents
                           .Where(entry => entry.TitleRequestId == item.Id && entry.Status == item.Status &&
                               PhaseTransitionEvents.Contains(entry.EventType))
                           .OrderByDescending(entry => entry.CreatedUtc).ThenByDescending(entry => entry.Id)
                           .Select(entry => (DateTime?)entry.CreatedUtc).FirstOrDefault() ?? item.CreatedUtc,
                       Updated = item.UpdatedUtc,
                       Created = item.CreatedUtc,
                       Barcode = EF.Functions.DataLength(item.Barcode) > 0 ? item.Barcode : "Not recorded",
                       Title = item.Title,
                       Format = EF.Functions.DataLength(format.Label) > 0 ? format.Label :
                           EF.Functions.DataLength(format.Code) > 0 ? format.Code : "Not recorded",
                       LibraryId = item.LibraryOrganizationId,
                       LibraryName = library.DisplayName,
                       Claim = EF.Functions.DataLength(item.ClaimedByDisplayName!) > 0 ? item.ClaimedByDisplayName! : "Unclaimed",
                       Identifier = EF.Functions.DataLength(item.Identifier!) > 0 ? item.Identifier! : "Not recorded",
                       CloseReason = item.CloseReason,
                       Version = item.RowVersion
                   };

        IOrderedQueryable<QueueOrderRow>? ordered = null;
        foreach (var sort in sorts ?? [])
        {
            // Grid.js uses ordinal string comparisons. The sentinel keeps trailing spaces significant in SQL.
            ordered = sort.Column switch
            {
                "barcode" => AddSort(item => EF.Functions.Collate(item.Barcode + "\u0001", BinaryCollation), sort.Direction),
                "title" => AddSort(item => EF.Functions.Collate(item.Title + "\u0001", BinaryCollation), sort.Direction),
                "format" => AddSort(item => EF.Functions.Collate(item.Format + "\u0001", BinaryCollation), sort.Direction),
                "submitted" => AddSort(item => item.Created, sort.Direction),
                "library" => AddSort(item => EF.Functions.Collate(item.LibraryName + "\u0001", BinaryCollation), sort.Direction),
                "claim" => AddSort(item => EF.Functions.Collate(item.Claim + "\u0001", BinaryCollation), sort.Direction),
                "identifier" => AddSort(item => EF.Functions.Collate(item.Identifier + "\u0001", BinaryCollation), sort.Direction),
                _ => throw new ArgumentOutOfRangeException(nameof(sorts))
            };
        }
        return (ordered?.ThenByDescending(item => item.PhaseEnteredAt) ?? rows.OrderByDescending(item => item.PhaseEnteredAt))
            .ThenByDescending(item => item.Updated).ThenByDescending(item => item.Created).ThenByDescending(item => item.Id);

        IOrderedQueryable<QueueOrderRow> AddSort<TKey>(Expression<Func<QueueOrderRow, TKey>> key, string direction) =>
            ordered is null
                ? direction == "asc" ? rows.OrderBy(key) : rows.OrderByDescending(key)
                : direction == "asc" ? ordered.ThenBy(key) : ordered.ThenByDescending(key);
    }

    private sealed record SimilarityRow(long Id, int LibraryOrganizationId, string Status, int? BibId,
        byte[] IdentifierKey, byte[] TitleKey);

    private static IQueryable<SimilarityRow> SimilarityPopulation(AsapDbContext context, int? organizationId)
    {
        var keys = context.Database.SqlQueryRaw<SimilarityRow>("""
            SELECT [Id], [LibraryOrganizationId], [Status], [BibId],
                [SimilarityIdentifier] AS [IdentifierKey], [SimilarityTitle] AS [TitleKey]
            FROM [asap].[TitleRequest]
            """);
        return organizationId is int id ? keys.Where(item => item.LibraryOrganizationId == id) : keys;
    }

    private static async Task<Dictionary<long, RelatedRequestSummary>> LoadRelatedAsync(
        AsapDbContext context, long[] ids, int? organizationId, CancellationToken cancellationToken)
    {
        var candidates = SimilarityPopulation(context, organizationId);
        var sources = SimilarityPopulation(context, null).Where(item => ids.Contains(item.Id));
        var identifiers = from source in sources
                          join other in candidates on source.IdentifierKey equals other.IdentifierKey
                          where EF.Functions.DataLength(source.IdentifierKey) > 0 && source.Id != other.Id
                          select new { SourceId = source.Id, other.Id, other.Status, other.LibraryOrganizationId };
        var bibs = from source in sources
                   join other in candidates on source.BibId equals other.BibId
                   where source.BibId != null && source.Id != other.Id
                   select new { SourceId = source.Id, other.Id, other.Status, other.LibraryOrganizationId };
        var titles = from source in sources
                     join other in candidates on source.TitleKey equals other.TitleKey
                     where EF.Functions.DataLength(source.TitleKey) > 0 && source.Id != other.Id
                     select new { SourceId = source.Id, other.Id, other.Status, other.LibraryOrganizationId };
        // UNION deduplicates requests found by multiple keys before status/library aggregation.
        var counts = await (from match in identifiers.Union(bibs).Union(titles)
                            join library in context.Organizations on match.LibraryOrganizationId equals library.Id
                            group match by new { match.SourceId, match.Status, match.LibraryOrganizationId, library.DisplayName } into bucket
                            select new
                            {
                                bucket.Key.SourceId,
                                Count = new RelatedRequestCount(bucket.Key.Status, bucket.Key.LibraryOrganizationId,
                                    bucket.Key.DisplayName, bucket.Count())
                            }).ToListAsync(cancellationToken);
        return counts.GroupBy(item => item.SourceId).ToDictionary(group => group.Key,
            group => new RelatedRequestSummary(group.Sum(item => item.Count.Count),
                group.Select(item => item.Count).OrderBy(item => item.LibraryOrgName).ThenBy(item => item.Status).ToArray()));
    }
}
