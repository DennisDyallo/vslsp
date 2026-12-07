namespace Sample;

// C# 14 extension block — OmniSharp's bundled Roslyn reported false errors here.
public static class StringExtensions
{
    extension(string value)
    {
        public bool IsBlank => string.IsNullOrWhiteSpace(value);

        public string Shout() => value.ToUpperInvariant() + "!";
    }
}
