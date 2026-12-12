#include <algorithm>
#include <array>
#include <cmath>
#include <iostream>
#include <numeric>
#include <vector>

// Continuous orthographic hidden-surface removal. No sampling or pixel buffer.
struct P { double x,y; P operator-(P q)const{return {x-q.x,y-q.y};} };
double cross(P a,P b){return a.x*b.y-a.y*b.x;}
struct Plane {double a,b,c; double at(P p)const{return a*p.x+b*p.y+c;}};
using Poly=std::vector<P>;
struct Box {
 double x0=1e20,y0=1e20,x1=-1e20,y1=-1e20,z0=1e20,z1=-1e20;
 void add(P p,double z){x0=std::min(x0,p.x);x1=std::max(x1,p.x);y0=std::min(y0,p.y);y1=std::max(y1,p.y);z0=std::min(z0,z);z1=std::max(z1,z);}
 void add(Box b){add({b.x0,b.y0},b.z0);add({b.x1,b.y1},b.z1);}
 bool intersects(Box b)const{return x0<b.x1 && b.x0<x1 && y0<b.y1 && b.y0<y1 && z1>=b.z0-1e-10;}
};
struct Tri { std::array<P,3> p; std::array<Plane,3> edges; Plane depth; Box box; int group; };
std::vector<Tri> ts;
std::vector<int> order;
struct Node {Box box;int l=-1,r=-1,start,end;unsigned long long groups=0;};
std::vector<Node> tree;
int build(int s,int e){
 int i=tree.size(); Node n{};n.start=s;n.end=e;
 for(int k=s;k<e;k++){auto& t=ts[order[k]];n.box.add(t.box);n.groups|=1ull<<t.group;}
 tree.push_back(n);
 if(e-s>8){
  bool x=n.box.x1-n.box.x0>=n.box.y1-n.box.y0;int m=(s+e)/2;
  std::nth_element(order.begin()+s,order.begin()+m,order.begin()+e,[&](int a,int b){
   auto u=ts[a].box,v=ts[b].box;
   return x?u.x0+u.x1<v.x0+v.x1:u.y0+u.y1<v.y0+v.y1;
  });
  int l=build(s,m),r=build(m,e);tree[i].l=l;tree[i].r=r;
 }
 return i;
}
void query(int i,const Tri& t,std::vector<int>& out){
 auto& n=tree[i];
 if(n.groups==(1ull<<t.group)||!n.box.intersects(t.box))return;
 if(n.l>=0){
  int l=n.l,r=n.r;
  if(tree[l].box.z1<tree[r].box.z1)std::swap(l,r);
  query(l,t,out);query(r,t,out);
 }else for(int k=n.start;k<n.end;k++){auto& u=ts[order[k]];if(u.group!=t.group&&u.box.intersects(t.box))out.push_back(order[k]);}
}
double area(const Poly& p){double s=0;for(size_t i=1;i+1<p.size();i++)s+=cross(p[i]-p[0],p[i+1]-p[0]);return s*0.5;}
bool useful(const Poly& p){return p.size()>=3 && area(p)>1e-8;}
void cut(const Poly& p, Plane l, Poly& in,Poly& out){
 if(p.empty())return;
 P a=p.back();double g=l.at(a);
 for(P b:p){
  double h=l.at(b);
  if((g>=0)!=(h>=0)){double u=g/(g-h);P q{a.x+u*(b.x-a.x),a.y+u*(b.y-a.y)};in.push_back(q);out.push_back(q);}
  (h>=0?in:out).push_back(b);a=b;g=h;
 }
}
void subtract(const Poly& p,const std::array<Plane,4>& planes,std::vector<Poly>& ans){
 // A separating half-plane avoids creating fragments on disjoint candidates.
 for(auto l:planes)if(std::none_of(p.begin(),p.end(),[&](P v){return l.at(v)>0.;})){ans.push_back(p);return;}
 Poly center=p;std::vector<Poly> remainder;
 for(auto l:planes){
  Poly in,out;cut(center,l,in,out);
  if(!useful(in)){ans.push_back(p);return;}
  if(useful(out))remainder.push_back(std::move(out));
  center=std::move(in);
 }
 for(auto& q:remainder)ans.push_back(std::move(q));
}
int main(){
 std::ios::sync_with_stdio(false);std::cin.tie(nullptr);
 std::cout.setf(std::ios::fixed);std::cout.precision(8);
 int g;std::array<double,3> z;
 while(std::cin>>g){
  if(g<0||g>=64)return 2;
  Tri t{};t.group=g;
  for(int j=0;j<3;j++){std::cin>>t.p[j].x>>t.p[j].y>>z[j];t.box.add(t.p[j],z[j]);}
  double det=cross(t.p[1]-t.p[0],t.p[2]-t.p[0]);if(std::abs(det)<1e-8)continue;
  if(det<0){std::swap(t.p[1],t.p[2]);std::swap(z[1],z[2]);det=-det;}
  P u=t.p[1]-t.p[0],v=t.p[2]-t.p[0];
  double a=((z[1]-z[0])*v.y-(z[2]-z[0])*u.y)/det,b=(u.x*(z[2]-z[0])-v.x*(z[1]-z[0]))/det;
  t.depth={a,b,z[0]-a*t.p[0].x-b*t.p[0].y};
  for(int j=0;j<3;j++){auto p=t.p[j],q=t.p[(j+1)%3]; t.edges[j]={p.y-q.y,q.x-p.x,cross(p,q)};}
  ts.push_back(t);
 }
 if(ts.empty())return 2;
 order.resize(ts.size());std::iota(order.begin(),order.end(),0);build(0,order.size());
 std::vector<int> ids;
 for(const auto& t:ts){
  ids.clear();query(0,t,ids);
  std::vector<Poly> fragments{Poly(t.p.begin(),t.p.end())};
  for(int k:ids){
   if(fragments.empty())break;
   auto& oc=ts[k];auto p=oc.depth,q=t.depth;
   Plane depth{p.a-q.a,p.b-q.b,p.c-q.c+(oc.group<t.group?1e-10:-1e-10)};
   std::array<Plane,4> planes{oc.edges[0],oc.edges[1],oc.edges[2],depth};
   std::vector<Poly> next;
   for(auto& f:fragments)subtract(f,planes,next);
   fragments=std::move(next);
  }
  for(const auto& f:fragments){
   std::cout<<t.group;
   for(P p:f)std::cout<<' '<<p.x<<' '<<p.y;
   std::cout<<'\n';
  }
 }
}
